"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { NewWorkOrderAdapter } from "@/factorylm-ui/NewWorkOrderAdapter";
import { parseWorkOrderPrefill } from "./prefill";

function NewWorkOrderRouteMount() {
  const searchParams = useSearchParams();
  return <NewWorkOrderAdapter prefill={parseWorkOrderPrefill(searchParams)} />;
}

export default function NewWorkOrderPage() {
  return (
    <Suspense>
      <NewWorkOrderRouteMount />
    </Suspense>
  );
}
