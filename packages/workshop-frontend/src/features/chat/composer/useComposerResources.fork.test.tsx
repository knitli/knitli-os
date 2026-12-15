// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

// Fork-owned: the composer's resource capsules when a modal-created connection is not attached.
// (The restart recovery this once pinned, knitli/knitli-site#640, is upstream's now: #1364.) The harness is duplicated from upstream's
// useComposerResources.test.tsx so that file stays untouched.

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { RpcStub } from "capnweb";
import type { GatekeeperClient, Overseer } from "@gadgets/workshop-shared/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComposerSelection } from "./composerDocument";
import { useComposerDraft } from "./draft/useComposerDraft";
import { useComposerResources } from "./useComposerResources";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const description = {
  url: "https://example.com/plan",
  title: "Plan",
  snippet: "Project plan",
  suggestedBindingName: "plan",
  tsType: "Plan",
};

type Connection = RpcStub<GatekeeperClient<any>>;

const fakeGatekeeper = (
  describeResource: () => Promise<typeof description> = async () => description,
  getId: () => Promise<number> = async () => 7,
) => {
  const dispose = vi.fn<() => void>();
  const remove = vi.fn<() => Promise<void>>(async () => {});
  return {
    dispose,
    remove,
    stub: {
      getId,
      describe: describeResource,
      getCreationSpec: async () => ({ type: "gatekeeper" as const, vendorId: "vendor" }),
      remove,
      [Symbol.dispose]: dispose,
    } as unknown as Connection,
  };
};

describe("useComposerResources after a connection restarts the workspace", () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    sessionStorage.clear();
  });

  const renderHarness = async (
    createCapsuleGatekeeper: () => Promise<null> = async () => null,
    getOverseer: () => RpcStub<Overseer> = () => ({}) as RpcStub<Overseer>,
  ) => {
    const onSelectionRequest = vi.fn<(
      selection: ComposerSelection,
      documentRevision: number,
    ) => void>();
    const onConnectionCreated = vi.fn<() => void>();
    const onError = vi.fn<(message: string) => void>();
    let controls: {
      draft: ReturnType<typeof useComposerDraft>;
      resources: ReturnType<typeof useComposerResources>;
    };
    const Harness = () => {
      const draft = useComposerDraft({ storageKey: undefined, logoSlot: "" });
      const resources = useComposerResources({
        createCapsuleGatekeeper,
        getOverseer,
        getDocumentSnapshot: draft.getDocumentSnapshot,
        commitDocumentEdit: draft.commitDocumentEdit,
        capsuleTokenText: (resource) => resource.title,
        onConnectionCreated,
        onSelectionRequest,
        onError,
      });
      controls = { draft, resources };
      return null;
    };
    container = document.createElement("div");
    root = createRoot(container);
    await act(async () => root!.render(<Harness />));
    return {
      get controls() { return controls; },
      onConnectionCreated,
      onError,
    };
  };

  it("discards a modal resource without reading it when no attach is pending", async () => {
    const getId = vi.fn<() => Promise<number>>(async () => 7);
    const gatekeeper = fakeGatekeeper(undefined, getId);
    const harness = await renderHarness();

    await act(async () => harness.controls.resources.attachCreated(gatekeeper.stub));

    expect(getId).not.toHaveBeenCalled();
    expect(gatekeeper.remove).toHaveBeenCalledOnce();
    expect(gatekeeper.dispose).toHaveBeenCalledOnce();
    expect(harness.onConnectionCreated).not.toHaveBeenCalled();
  });
});
