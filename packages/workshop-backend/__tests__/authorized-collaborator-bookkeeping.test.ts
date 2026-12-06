import { describe, expect, it } from "vitest";
import { env, RpcStub as NativeRpcStub } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";

import type { OverseerDurableObject } from "../src/overseer.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

// Opens a collaborator's session on the real overseer while the owner lookup, the listing write
// and the reconcile are scripted. Each step is recorded in `events`, and `authorized` flips access.
async function openWithScript(
  name: string,
  script: { failRecord?: boolean; revokeAt?: "lookup" | "record" },
) {
  const stub = env.TEST_OVERSEER.getByName(`bookkeeping-${name}-${crypto.randomUUID()}`);
  return await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    const impl = (instance as unknown as { impl: any }).impl;
    const lookupStarted = Promise.withResolvers<void>();
    const releaseLookup = Promise.withResolvers<{ type: "user"; id: string; name: string }>();
    const events: string[] = [];
    let authorized = true;
    const ownerUserId = "owner-user";
    const collaboratorUserId = "collaborator-user";
    const collaboratorProfileId = "collaborator-profile";
    const owner = {
      whoami: async () => {
        events.push("lookup");
        lookupStarted.resolve();
        return await releaseLookup.promise;
      },
    };
    const collaborator = {
      recordSharedWorkspaceOpen: async () => {
        events.push("record");
        if (script.revokeAt === "record") authorized = false;
        if (script.failRecord) throw new Error("ambiguous write failure");
      },
      forgetSharedWorkspace: async () => events.push("forget"),
      updateSharedWorkspaceRole: async (_id: string, role: string) => events.push(`update-role:${role}`),
    };
    const sharing = {
      getEffectiveAccess: () => authorized ? { role: "build" } : undefined,
    };

    impl.ownerId = ownerUserId;
    impl.storage.ownerId.put(ownerUserId);
    impl.users = {
      idFromString: (id: string) => id,
      get: (id: string) => id === ownerUserId ? owner : collaborator,
    };
    impl.ensureAmbientCapsules = async () => {};
    impl.syncDirectory = () => {};
    impl.getSharingManager = async () => sharing;
    impl.ensureObserver = async () => {};
    impl.assertNoRevocationPending = () => {};
    impl.isWorkspaceSharingProhibited = () => false;
    impl.isRevocationPaused = () => !authorized;
    impl.syncOutputsTo = async () => {
      events.push("sync");
      return true;
    };

    using notifyClosed = new NativeRpcStub<() => void>(() => {});
    const opened = await instance.open(collaboratorUserId, collaboratorProfileId, notifyClosed);
    try {
      await lookupStarted.promise;
      if (script.revokeAt === "lookup") authorized = false;
      releaseLookup.resolve({ type: "user", id: "owner-profile", name: "Owner" });
      // The open callback is detached: give it a turn to reach the write, or the early return.
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      releaseLookup.resolve({ type: "user", id: "owner-profile", name: "Owner" });
      (opened as unknown as { [Symbol.dispose]?(): void })[Symbol.dispose]?.();
    }
    return events;
  });
}

describe("authorized collaborator bookkeeping", () => {
  it("writes nothing when authority changes during the owner lookup", async () => {
    expect(await openWithScript("lookup-revoked", { revokeAt: "lookup" })).toEqual(["lookup"]);
  });

  it("records an open that stays authorized, and reconciles nothing", async () => {
    expect(await openWithScript("authorized", {})).toEqual(["lookup", "record"]);
  });

  it("forgets a listing an ambiguous failure may have created once authority is gone", async () => {
    expect(await openWithScript("failed-revoked", { failRecord: true, revokeAt: "record" }))
      .toEqual(["lookup", "record", "forget"]);
  });

  it("does not forget a listing a revoke landed on during a successful write; it queues the change", async () => {
    expect(await openWithScript("recorded-revoked", { revokeAt: "record" })).toEqual(["lookup", "record"]);
  });

  it("leaves a failed record alone while authority is unchanged", async () => {
    expect(await openWithScript("failed-authorized", { failRecord: true })).toEqual(["lookup", "record"]);
  });
});
