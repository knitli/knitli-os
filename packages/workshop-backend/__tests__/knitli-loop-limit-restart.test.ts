// The runtime refuses a call once the loop counter behind it is exhausted, and a workspace object's
// outgoing channels can hold an exhausted counter with nothing recursing: every call it makes to a
// user object is then refused until the instance is replaced. So the workspace restarts itself
// (scheduleAccessRestart) when one of its own user-object calls is refused that way -- at most
// once per instance, and never while the instance is young, which bounds how often a restart that
// did not clear the condition can repeat.
//
// Fork: the loop-limit restart cases upstream's loop-limit-restart.test.ts does not cover (kept
// out of that file so it stays byte-identical to upstream). Fixtures mirror that file.
//
// Runs against a real OverseerDurableObject (the TEST_OVERSEER binding). Local workerd has no loop
// limit, so the user object is a fake whose calls reject. scheduleAccessRestart is replaced with a
// recorder: a real ctx.abort() would kill the test DO.

import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { OverseerDurableObject } from "../src/overseer.js";
import { openFakeOverseer } from "./fixtures.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const OWNER_ID = "owner-user-id";

const LOOP_LIMIT_MESSAGE =
    "Subrequest depth limit exceeded. This request looped back into the Workers runtime too " +
    "many times. This can happen e.g. if you have a Worker or Durable Object that calls other " +
    "Workers or objects recursively.";

// The age an instance must reach before a loop-limit rejection restarts it.
const MIN_AGE_MS = 60_000;

const RESTART_REASON = "Gadget restarted because its subrequest depth was exhausted.";

let doCounter = 0;

// Runs `fn` against a fresh workspace whose instance is `ageMs` old, with every restart it
// schedules recorded instead of performed.
async function withImpl(
    fn: (impl: any, restarts: string[]) => Promise<void>, ageMs = MIN_AGE_MS): Promise<void> {
  let stub = env.TEST_OVERSEER.getByName(`loop-limit-restart-${++doCounter}`);
  await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    let impl = (instance as unknown as { impl: any }).impl;
    impl.ownerId = OWNER_ID;
    // Known, so that a listing push asks the owner's user object nothing but to take it.
    impl.ownerProfileId = "owner-profile";
    let restarts: string[] = [];
    impl.scheduleAccessRestart = async (reason: string) => { restarts.push(reason); };
    // streamGeneration is the instance's creation time, so pinning the clock pins its age.
    vi.spyOn(Date, "now").mockReturnValue(impl.streamGeneration + ageMs);
    await fn(impl, restarts);
  });
}

// Replaces the user namespace with one whose every user object rejects each call with `error`.
// Returns the names of the calls made, so a test that expects no restart can still show that the
// rejection happened.
function rejectUserCalls(impl: any, error: unknown): string[] {
  let calls: string[] = [];
  let reject = (method: string) => async () => {
    calls.push(method);
    throw error;
  };
  let user = {
    id: { toString: () => OWNER_ID },
    syncWorkspaceListing: reject("syncWorkspaceListing"),
    listProvidedAccounts: reject("listProvidedAccounts"),
    listModels: reject("listModels"),
    getChatContext: reject("getChatContext"),
    whoami: reject("whoami"),
    whoamiIfExists: reject("whoamiIfExists"),
    getWorkspace: reject("getWorkspace"),
    listBlueprints: reject("listBlueprints"),
    listLibraryBlueprints: reject("listLibraryBlueprints"),
    updateBlueprint: reject("updateBlueprint"),
    deleteBlueprint: reject("deleteBlueprint"),
    forgetSharedWorkspace: reject("forgetSharedWorkspace"),
    updateSharedWorkspaceRole: reject("updateSharedWorkspaceRole"),
  };
  impl.users = { idFromString: (id: string) => id, idFromName: (id: string) => id, get: () => user };
  return calls;
}

// The entries the logger wrote for `event` through the spied console method.
function logged(spy: ReturnType<typeof vi.spyOn>, event: string): Record<string, unknown>[] {
  return spy.mock.calls.map(([entry]) => entry as Record<string, unknown>)
      .filter(entry => entry.event === event);
}

// A listing push is fire-and-forget; give its rejection a turn to be handled.
function settle(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}

describe("restarting a workspace whose loop counter is exhausted: fork paths", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("a refused owner profile lookup restarts the workspace",
      () => withImpl(async (impl, restarts) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let error = new Error(LOOP_LIMIT_MESSAGE);
    let calls = rejectUserCalls(impl, error);
    // withImpl pins the owner's profile; unpinned, the lookup asks the owner's user object.
    impl.ownerProfileId = undefined;

    await expect(impl.getOwnerProfileId()).rejects.toBe(error);

    expect(calls).toEqual(["whoami"]);
    expect(restarts).toEqual([RESTART_REASON]);
  }));

  it("a refused blueprint library listing restarts the workspace",
      () => withImpl(async (impl, restarts) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let error = new Error(LOOP_LIMIT_MESSAGE);
    let calls = rejectUserCalls(impl, error);
    // The featured/formats legs read KV, not the user object; an empty mirror keeps this about
    // the user calls.
    impl.env = {
      ...impl.env,
      BLUEPRINTS: { get: async () => null },
    };

    await expect(impl.listAvailableBlueprints({ type: "user", id: OWNER_ID, name: "Owner" }))
        .rejects.toBe(error);

    expect(calls).toEqual(["listBlueprints", "listLibraryBlueprints"]);
    expect(restarts).toEqual([RESTART_REASON]);
  }));

  it("a refused action association restarts the workspace",
      () => withImpl(async (impl, restarts) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = rejectUserCalls(impl, new Error(LOOP_LIMIT_MESSAGE));
    impl.storage.gatekeepers.put({
      id: 1, resourceTitle: "Connection 1", class: {} as any,
      creationSpec: {
        type: "gatekeeper", vendorId: "messaging",
        resourceUrl: "https://example.com/1", typeUrlPattern: "https://*",
      },
    });

    // The chat it names must exist: an action for a deleted chat is blocked.
    let started = new Date();
    impl.storage.chatMeta.put({ id: 7, title: "Chat", started, lastActive: started, mode: "review" });
    // A gadget-caller action naming a chat posts its card through the owner's chat context (a
    // user caller's chat is a slash command's, whose own event already shows it).
    // Association is fire-and-forget, so settle before asserting.
    await impl.submitAction(1, 0, {
      title: "Do it", description: "Does it.", descriptionIsComplete: true,
      implementsRevert: false,
    }, { from: "gadget", gadgetId: 100, chatId: 7 });
    await settle();

    // The failed post also resyncs the owner's listing, which the same refusal rejects.
    expect(calls.toSorted()).toEqual(["getChatContext", "syncWorkspaceListing"]);
    expect(restarts).toEqual([RESTART_REASON]);
    expect(logged(warnings, "action.chat.message.post.failed")).toHaveLength(1);
  }));

  it("a refused blueprint deletion restarts the workspace",
      () => withImpl(async (impl, restarts) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let error = new Error(LOOP_LIMIT_MESSAGE);
    let calls = rejectUserCalls(impl, error);
    impl.env = {
      ...impl.env,
      BLUEPRINTS: { delete: async () => {} },
      BLUEPRINT_CONTENT: {
        delete: async () => {},
        list: async () => ({ objects: [], truncated: false }),
      },
    };
    Object.defineProperty(impl.ctx, "exports", {
      value: { AdminSettings: { getByName: () => ({ deleteFeaturedBlueprint: async () => {} }) } },
      configurable: true,
    });

    await expect(impl.deleteBlueprintPropagation({ id: "bp1", metadata: { version: 1 } }))
        .rejects.toBe(error);

    expect(calls).toEqual(["deleteBlueprint"]);
    expect(restarts).toEqual([RESTART_REASON]);
  }));

  it("a refused collaborator lookup restarts the workspace",
      () => withImpl(async (impl, restarts) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let error = new Error(LOOP_LIMIT_MESSAGE);
    let calls = rejectUserCalls(impl, error);
    // A real build client interface over the real impl's users: addCollaborator checks the
    // account through a wrapped stub.
    let client = await openFakeOverseer({}, { impl: {
      users: impl.users,
      wrapUserDo: (stub: unknown) => impl.wrapUserDo(stub),
    } });

    await expect(client.addCollaborator("ghost", "workspace")).rejects.toBe(error);

    // Opening the client probes the profile for presence first (also a wrapped stub).
    expect(calls).toEqual(["whoami", "whoamiIfExists"]);
    expect(restarts).toEqual([RESTART_REASON]);
  }));

  it("a refused first-open ownership check restarts the workspace",
      () => withImpl(async (impl, restarts) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let error = new Error(LOOP_LIMIT_MESSAGE);
    let calls = rejectUserCalls(impl, error);

    // Owner unset: open takes the first-open path, whose ownership check is the first user
    // call. It rejects before any client exists, so no presence probe precedes it.
    await expect(openFakeOverseer({}, {
      impl: {
        ownerId: undefined,
        users: impl.users,
        wrapUserDo: (stub: unknown) => impl.wrapUserDo(stub),
      },
    })).rejects.toBe(error);

    expect(calls).toEqual(["getWorkspace"]);
    expect(restarts).toEqual([RESTART_REASON]);
  }));
});
