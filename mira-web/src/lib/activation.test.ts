import { describe, test, expect, mock } from "bun:test";
import { finalizeActivation, provisionAtlasAccount, type ActivationDeps } from "./activation";

const baseTenant = {
  id: "t_123",
  email: "mike@example.com",
  first_name: "Mike",
  company: "ACME",
  tier: "active",
  stripe_customer_id: "cus_1",
  stripe_subscription_id: "sub_1",
  atlas_password: "pw",
  atlas_company_id: 0,
  atlas_user_id: 0,
  atlas_provisioning_status: "pending",
  activation_email_status: "pending",
  demo_seed_status: "pending",
  provisioning_attempts: 0,
  provisioning_last_attempt_at: null,
  provisioning_last_error: null,
  inbox_slug: null,
  created_at: "2026-04-15T00:00:00Z",
} as const;

function makeDeps(overrides: Partial<ActivationDeps> = {}): ActivationDeps {
  return {
    canProvisionAtlas: mock(async () => true),
    signinTenantAtlas: mock(async () => ({ accessToken: "tenant-token" })),
    signinAtlasUser: mock(async () => { throw new Error("No existing Atlas account"); }),
    signupUser: mock(async () => ({ companyId: 42, userId: 7, accessToken: "tok" })),
    updateTenantAtlas: mock(async () => {}),
    seedDemoData: mock(async () => {}),
    updateTenantSeedStatus: mock(async () => {}),
    signToken: mock(async () => "jwt"),
    sendActivatedEmail: mock(async (...args: Parameters<ActivationDeps["sendActivatedEmail"]>) =>
      await args[6]?.() === false ? null : true),
    updateTenantEmailStatus: mock(async () => {}),
    recordProvisioningAttempt: mock(async () => {}),
    deriveAtlasPassword: mock(() => "derived-pw"),
    ...overrides,
  };
}

describe("finalizeActivation", () => {
  test("happy path: all three steps succeed", async () => {
    const deps = makeDeps();
    const result = await finalizeActivation(baseTenant, deps);
    expect(result).toEqual({
      atlas: "ok",
      demo: "ok",
      email: "sent",
      token: "jwt",
    });
    expect(deps.updateTenantAtlas).toHaveBeenCalledWith("t_123", 42, 7, "ok");
    expect(deps.seedDemoData).toHaveBeenCalledWith("tok", "t_123");
    expect(deps.updateTenantSeedStatus).toHaveBeenCalledWith("t_123", "ok");
    expect(deps.updateTenantEmailStatus).toHaveBeenCalledWith("t_123", "sent");
    expect(deps.recordProvisioningAttempt).toHaveBeenCalledWith("t_123", null);
  });

  test("a current paid receipt permits welcome dispatch after preparation", async () => {
    const calls: string[] = [];
    const deps = makeDeps({
      seedDemoData: mock(async () => { calls.push("seed"); }),
      signToken: mock(async () => { calls.push("sign"); return "jwt"; }),
      canSendWelcome: mock(async () => { calls.push("check"); return true; }),
      sendActivatedEmail: mock(async (...args: Parameters<ActivationDeps["sendActivatedEmail"]>) => {
        if (await args[6]?.() === false) return null;
        calls.push("send");
        return true;
      }),
    });
    expect((await finalizeActivation(baseTenant, deps)).email).toBe("sent");
    expect(calls).toEqual(["seed", "sign", "check", "send"]);
    expect(deps.canSendWelcome).toHaveBeenCalledWith(baseTenant.id);
  });

  test("superseded paid Checkout skips welcome and email bookkeeping", async () => {
    const deps = makeDeps({ canSendWelcome: mock(async () => false) });
    expect(await finalizeActivation(baseTenant, deps)).toEqual({ atlas: "ok", demo: "ok", email: "pending", token: null });
    expect(deps.canSendWelcome).toHaveBeenCalledTimes(1);
    expect(deps.updateTenantEmailStatus).not.toHaveBeenCalled();
  });

  test("an unavailable receipt read leaves the webhook free to retry", async () => {
    const deps = makeDeps({ canSendWelcome: mock(async () => { throw new Error("receipt unavailable"); }) });
    await expect(finalizeActivation(baseTenant, deps)).rejects.toThrow("receipt unavailable");
    expect(deps.updateTenantEmailStatus).not.toHaveBeenCalled();
  });

  test("entitlement is rechecked after Atlas sign-in and before demo seeding", async () => {
    let current = true;
    const deps = makeDeps({
      canProvisionAtlas: mock(async () => current),
      signinTenantAtlas: mock(async () => { current = false; return { accessToken: "tenant-token" }; }),
      canSendWelcome: mock(async () => current),
    });
    const result = await finalizeActivation({
      ...baseTenant, atlas_company_id: 42, atlas_user_id: 7, atlas_provisioning_status: "ok",
    }, deps);
    expect(result).toEqual({ atlas: "ok", demo: "pending", email: "pending", token: null });
    expect(deps.seedDemoData).not.toHaveBeenCalled();
    expect(deps.updateTenantSeedStatus).not.toHaveBeenCalled();
    expect(deps.updateTenantEmailStatus).not.toHaveBeenCalled();
  });

  test("does not report demo setup as complete when the status write is superseded", async () => {
    const deps = makeDeps({ updateTenantSeedStatus: mock(async () => false) });
    expect((await finalizeActivation(baseTenant, deps)).demo).toBe("pending");
  });

  test("a plan without Atlas sends a Hub welcome without reusing old Atlas credentials", async () => {
    const deps = makeDeps({ canProvisionAtlas: mock(async () => false) });
    const result = await finalizeActivation({
      ...baseTenant, atlas_company_id: 42, atlas_user_id: 7, atlas_provisioning_status: "ok",
    }, deps);
    expect(result).toEqual({ atlas: "not_applicable", demo: "not_applicable", email: "sent", token: "jwt" });
    expect(deps.signupUser).not.toHaveBeenCalled();
    expect(deps.signinTenantAtlas).not.toHaveBeenCalled();
    expect(deps.seedDemoData).not.toHaveBeenCalled();
    expect(deps.signToken).toHaveBeenCalledWith({
      tenantId: "t_123", email: "mike@example.com", tier: "active", atlasCompanyId: 0, atlasUserId: 0, atlasRole: "USER",
    });
    expect(deps.sendActivatedEmail).toHaveBeenCalledWith("mike@example.com", "Mike", "ACME", "jwt", null, false, undefined);
  });

  test("an incomplete new Atlas account cannot seed demo records", async () => {
    const deps = makeDeps({ signupUser: mock(async () => ({ companyId: 42, userId: 0, accessToken: "tok" })) });
    const result = await finalizeActivation(baseTenant, deps);
    expect(result.atlas).toBe("failed");
    expect(deps.seedDemoData).not.toHaveBeenCalled();
    expect(deps.updateTenantAtlas).toHaveBeenCalledWith("t_123", 0, 0, "failed");
  });

  test("atlas fails: logs error, skips demo seed, STILL sends activation email", async () => {
    const deps = makeDeps({
      signupUser: mock(async () => { throw new Error("atlas 500"); }),
    });
    const result = await finalizeActivation(baseTenant, deps);
    expect(result.atlas).toBe("failed");
    expect(result.demo).toBe("pending");
    expect(result.email).toBe("sent");
    expect(result.token).toBe("jwt");
    expect(deps.seedDemoData).not.toHaveBeenCalled();
    expect(deps.signToken).toHaveBeenCalledWith({
      tenantId: "t_123",
      email: "mike@example.com",
      tier: "active",
      atlasCompanyId: 0,
      atlasUserId: 0,
      atlasRole: "USER",
    });
    expect(deps.sendActivatedEmail).toHaveBeenCalledTimes(1);
    expect(deps.updateTenantAtlas).toHaveBeenCalledWith("t_123", 0, 0, "failed");
    expect(deps.recordProvisioningAttempt).toHaveBeenCalledWith("t_123", "atlas 500");
    expect(deps.updateTenantEmailStatus).toHaveBeenCalledWith("t_123", "sent");
  });

  test("atlas fails AND atlas bookkeeping throws: activation email STILL sends", async () => {
    const deps = makeDeps({
      signupUser: mock(async () => { throw new Error("atlas timeout"); }),
      updateTenantAtlas: mock(async () => { throw new Error("db timeout"); }),
    });
    const result = await finalizeActivation(baseTenant, deps);
    expect(result.atlas).toBe("failed");
    expect(result.demo).toBe("pending");
    expect(result.email).toBe("sent");
    expect(result.token).toBe("jwt");
    expect(deps.sendActivatedEmail).toHaveBeenCalledTimes(1);
  });

  test("atlas fails AND email also fails: returns structured failure without throwing", async () => {
    const deps = makeDeps({
      signupUser: mock(async () => { throw new Error("atlas timeout"); }),
      sendActivatedEmail: mock(async () => false),
    });
    const result = await finalizeActivation(baseTenant, deps);
    expect(result.atlas).toBe("failed");
    expect(result.demo).toBe("pending");
    expect(result.email).toBe("failed");
    expect(result.token).toBe("jwt");
    expect(deps.updateTenantEmailStatus).toHaveBeenCalledWith("t_123", "failed");
  });

  test("demo seed fails: non-fatal, email still sends", async () => {
    const deps = makeDeps({
      seedDemoData: mock(async () => { throw new Error("seed blew up"); }),
    });
    const result = await finalizeActivation(baseTenant, deps);
    expect(result.atlas).toBe("ok");
    expect(result.demo).toBe("failed");
    expect(result.email).toBe("sent");
    expect(deps.sendActivatedEmail).toHaveBeenCalled();
    expect(deps.updateTenantSeedStatus).toHaveBeenCalledWith("t_123", "failed");
  });

  test("email returns false (Resend down): status recorded as failed", async () => {
    const deps = makeDeps({
      sendActivatedEmail: mock(async () => false),
    });
    const result = await finalizeActivation(baseTenant, deps);
    expect(result.atlas).toBe("ok");
    expect(result.demo).toBe("ok");
    expect(result.email).toBe("failed");
    expect(deps.updateTenantEmailStatus).toHaveBeenCalledWith("t_123", "failed");
  });

  test("retry when atlas already ok: skips signup, still runs seed + email", async () => {
    const tenantAlreadyProvisioned = {
      ...baseTenant,
      atlas_company_id: 42,
      atlas_user_id: 7,
      atlas_provisioning_status: "ok",
    };
    const deps = makeDeps();
    const result = await finalizeActivation(tenantAlreadyProvisioned, deps);
    expect(deps.signupUser).not.toHaveBeenCalled();
    expect(deps.updateTenantAtlas).not.toHaveBeenCalled();  // not re-written
    expect(result.atlas).toBe("ok");
    expect(deps.signinTenantAtlas).toHaveBeenCalledWith(tenantAlreadyProvisioned);
    expect(deps.seedDemoData).toHaveBeenCalledWith("tenant-token", "t_123");
    expect(deps.sendActivatedEmail).toHaveBeenCalled();
    expect(result.email).toBe("sent");
  });

  test("signToken throws: atlas + seed still succeed, email=failed, token=null", async () => {
    const deps = makeDeps({
      signToken: mock(async () => { throw new Error("jwt secret missing"); }),
    });
    const result = await finalizeActivation(baseTenant, deps);
    expect(result.atlas).toBe("ok");
    expect(result.demo).toBe("ok");
    expect(result.email).toBe("failed");
    expect(result.token).toBeNull();
    expect(deps.updateTenantEmailStatus).toHaveBeenCalledWith("t_123", "failed");
  });

  test("an account that could not be bound cannot seed or grant Atlas admin access", async () => {
    const deps = makeDeps({
      updateTenantAtlas: mock(async () => { throw new Error("neon blip"); }),
    });
    const result = await finalizeActivation(baseTenant, deps);
    expect(result.atlas).toBe("failed");
    expect(result.demo).toBe("pending");
    expect(result.email).toBe("sent");
    expect(deps.seedDemoData).not.toHaveBeenCalled();
    expect(deps.signToken).toHaveBeenCalledWith(expect.objectContaining({
      atlasCompanyId: 0, atlasUserId: 0, atlasRole: "USER",
    }));
    expect(deps.sendActivatedEmail).toHaveBeenCalledWith("mike@example.com", "Mike", "ACME", "jwt", null, false, undefined);
  });

  test("sendActivatedEmail throws: result email=failed, no crash", async () => {
    const deps = makeDeps({
      sendActivatedEmail: mock(async () => { throw new Error("resend 500"); }),
    });
    const result = await finalizeActivation(baseTenant, deps);
    expect(result.atlas).toBe("ok");
    expect(result.demo).toBe("ok");
    expect(result.email).toBe("failed");
  });
});

describe("provisionAtlasAccount", () => {
  test("provisions and recovers the same account after a first persistence attempt failed", async () => {
    const account = { companyId: 42, userId: 7, accessToken: "tenant-token" };
    const deps = makeDeps({
      signupUser: mock(async () => account).mockResolvedValueOnce(account).mockRejectedValueOnce(new Error("Email already registered")),
      signinAtlasUser: mock(async () => account),
    });
    // The second attempt receives the same unprovisioned database record.
    await expect(provisionAtlasAccount(baseTenant, deps)).resolves.toEqual(account);
    await expect(provisionAtlasAccount(baseTenant, deps)).resolves.toEqual(account);
    expect(deps.deriveAtlasPassword).toHaveBeenCalledWith(baseTenant.id);
    expect(deps.signinAtlasUser).toHaveBeenCalledWith(baseTenant.email, "derived-pw");
    expect(deps.seedDemoData).not.toHaveBeenCalled();
    expect(deps.sendActivatedEmail).not.toHaveBeenCalled();
  });

  test("does not adopt an Atlas account whose identifiers differ from the existing binding", async () => {
    const deps = makeDeps({ signinAtlasUser: mock(async () => ({ companyId: 44, userId: 7, accessToken: "tenant-token" })) });
    await expect(provisionAtlasAccount({ ...baseTenant, atlas_company_id: 42, atlas_user_id: 7 }, deps))
      .rejects.toThrow("Atlas account does not match the bound tenant");
    expect(deps.signupUser).not.toHaveBeenCalled();
  });

  test("does not start recovery sign-in when authorization ended during signup", async () => {
    let current = true;
    const deps = makeDeps({ signupUser: mock(async () => { current = false; throw new Error("Signup unavailable"); }) });
    await expect(provisionAtlasAccount(baseTenant, deps, async () => current)).rejects.toThrow("Atlas activation entitlement changed");
    expect(deps.signupUser).toHaveBeenCalledTimes(1);
    expect(deps.signinAtlasUser).not.toHaveBeenCalled();
  });
});
