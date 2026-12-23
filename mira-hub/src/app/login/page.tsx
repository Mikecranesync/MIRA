import type { Metadata } from "next";
import LoginForm from "./login-form";

export const metadata: Metadata = {
  title: "Sign in",
  description: "Sign in to MIRA by FactoryLM — grounded industrial maintenance AI.",
  alternates: { canonical: "/login" },
  openGraph: {
    title: "Sign in · MIRA",
    description: "Sign in to MIRA by FactoryLM — grounded industrial maintenance AI.",
    url: "/login",
    type: "website",
    images: ["https://factorylm.com/og-image.png"],
  },
  robots: { index: true, follow: true },
};

export default function LoginPage() {
  return <LoginForm />;
}
