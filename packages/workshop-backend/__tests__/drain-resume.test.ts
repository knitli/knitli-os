// A drain that auto-applies a user/OpenAPI-caller action resumes the agent turn waiting on
// it, just as a manual approval does: #recordApproval fans non-agent decisions out to every chat
// whose current turn references the action, so a staged action applied once staging stops
// holding it (here, restricted data was latched while it was submitted) resumes that turn.

import { describe, expect, it, vi } from "vitest";
import { env, RpcStub as NativeRpcStub } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { AiChatAuthorInfo } from "@gadgets/workshop-shared/api";
import { OverseerDurableObject } from "../src/overseer.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const USER: AiChatAuthorInfo = { type: "user", id: "alice", name: "Alice" };
const AGENT: AiChatAuthorInfo = { type: "agent", id: "test-model", name: "Test Model" };
const GATEKEEPER = 1;
const CHAT_ID = 1;
const SEND = { tag: "messaging.send", label: "Send a message" };

const MANUAL_GATE = {
  title: "Manual gate", description: "Needs a human.", descriptionIsComplete: true,
  implementsRevert: false, actionKind: { tag: "messaging.delete", label: "Delete" },
  awaitDecision: true,
};
const AUTO_SEND = {
  title: "Auto send", description: "Sends one message.", descriptionIsComplete: true,
  implementsRevert: false, actionKind: SEND, autoApprovable: true, awaitDecision: true,
};

describe("drain resume for non-agent waiters", () => {
  it("resumes a turn whose last awaited action a drain auto-applies", async () => {
    let stub = env.TEST_OVERSEER.getByName(`drain-resume-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = (instance as unknown as { impl: any }).impl;
      impl.ownerId = USER.id;
      impl.storage.ownerId.put(USER.id);
      impl.users = {
        idFromString: (id: string) => id, idFromName: (name: string) => name,
        get: () => ({
          id: { toString: () => USER.id },
          whoami: async () => USER,
          getChatContext: async () => ({
            profile: USER,
            aiModel: {
              profile: AGENT,
              config: { provider: "openai", model: "test-model", apiToken: "" },
            },
          }),
        }),
      };
      impl.ensureAmbientCapsules = async () => {};
      let startAgent = vi.fn();
      let resume = vi.spyOn(impl, "resumeAgentAfterDecision");
      impl.startAgent = startAgent;
      impl.getGatekeeperFacet = () => ({ applyAction: async () => {} });
      impl.storage.gatekeepers.put({
        id: GATEKEEPER, class: {} as any, resourceTitle: "Knitli Messaging",
        creationSpec: { type: "ambient", vendorId: "messaging", accountId: 7 },
      });

      using notifyClosed = new NativeRpcStub<() => void>(() => {});
      let overseer: any = await instance.open(USER.id, "owner-profile", notifyClosed);
      try {
        // Capture background drains so the test can flush them deterministically.
        let waited: Promise<unknown>[] = [];
        impl.ctx.waitUntil = (promise: Promise<unknown>) => { waited.push(promise); };
        let flushBackground = async () => {
          await Promise.all(waited.splice(0));
        };

        // A suspended turn: no active agent, with agent-authored cards referencing both
        // actions below. Staged actions apply as soon as they are submitted, so latch restricted
        // data first: staging holds them until it clears.
        let started = new Date("2026-10-04T00:00:00Z");
        impl.storage.chatMeta.put(
            { id: CHAT_ID, title: "Chat", started, lastActive: started, mode: "review" });
        impl.addChatMessages(CHAT_ID, USER, [{ type: "message", message: "Do the thing." }]);
        // The suspended turn's execution record: it is what a decision resumes (no agent runs).
        impl.storage.activeAgents.put({
          chatId: CHAT_ID, initiatorUserId: USER.id, modelId: AGENT.id, initiator: USER,
        });
        impl.storage.containsRestrictedData.put(true);
        await impl.submitAction(GATEKEEPER, 0, MANUAL_GATE, { from: "user" });
        await impl.submitAction(GATEKEEPER, 0, AUTO_SEND, { from: "user" });
        let [manual, auto] = [...impl.storage.actions.list()]
            .filter((rec: any) => rec.type === "action")
            .toSorted((a: any, b: any) => a.id - b.id);
        impl.addChatMessages(CHAT_ID, AGENT, [
          { type: "action", actionId: manual.id }, { type: "action", actionId: auto.id },
        ]);

        await overseer.setAutoApprovedActionKind(GATEKEEPER, SEND);
        await flushBackground();
        // Staging holds both while restricted data is latched; nothing is applied yet.
        expect(impl.storage.actions.get(manual.id).state).toBe("pending");
        expect(impl.storage.actions.get(auto.id).state).toBe("pending");
        expect(impl.storage.chatMeta.get(CHAT_ID).activeAgent).toBeUndefined();

        impl.storage.containsRestrictedData.put(false);
        await impl.drainAutoApprovals(GATEKEEPER);
        await flushBackground();

        expect(impl.storage.actions.get(auto.id).state).toBe("approved");
        // The last awaited action's approval resumes the suspended turn, durably (upstream's
        // resume, not startAgent); the turn then runs and ends with no real model behind it.
        expect(resume).toHaveBeenCalledWith(CHAT_ID, auto.id);
        // The manual gate still holds the turn, so the suspended execution must be kept for it: a
        // wait that ignored these non-agent-caller actions would find none and discard it.
        expect(impl.storage.activeAgents.get(CHAT_ID)).toBeDefined();
        expect(startAgent).not.toHaveBeenCalled();
      } finally {
        overseer[Symbol.dispose]?.();
      }
    });
  }, 30000);
});
