/**
 * Runs a collaborator's open bookkeeping (listing the gadget on their home page, then sending
 * its outputs) with authority rechecked at every remote-call boundary. `isAuthorized` must be
 * synchronous, so no listing write or output sync follows an asynchronous gap without a fresh
 * decision. If authority changes after a write succeeds, `onRecordedButUnauthorized` runs, which
 * queues the change through the User DO's journal. If the write fails and authority has changed,
 * `reconcileAmbiguousListing` runs, since the write's completion is unknown (it may have created
 * the listing).
 */
export async function runAuthorizedCollaboratorBookkeeping<OwnerProfile>({
  resolveOwnerProfile,
  isAuthorized,
  recordSharedWorkspaceOpen,
  onRecordedButUnauthorized,
  reconcileAmbiguousListing,
  syncOutputs,
  reportError,
}: {
  resolveOwnerProfile: () => Promise<OwnerProfile>;
  isAuthorized: () => boolean;
  recordSharedWorkspaceOpen: (ownerProfile: OwnerProfile) => Promise<void>;
  onRecordedButUnauthorized: () => Promise<void>;
  reconcileAmbiguousListing: () => Promise<void>;
  syncOutputs: () => Promise<void>;
  reportError: (operation: "record" | "reconcile" | "sync", error: unknown) => void;
}): Promise<void> {
  const reconcile = async (step: () => Promise<void>): Promise<void> => {
    try {
      await step();
    } catch (error) {
      reportError("reconcile", error);
    }
  };

  let ownerProfile: OwnerProfile;
  try {
    ownerProfile = await resolveOwnerProfile();
  } catch (error) {
    reportError("record", error);
    return;
  }
  // Nothing has been written yet, so nothing needs reconciling.
  if (!isAuthorized()) return;

  try {
    await recordSharedWorkspaceOpen(ownerProfile);
  } catch (error) {
    reportError("record", error);
    if (!isAuthorized()) await reconcile(reconcileAmbiguousListing);
    return;
  }

  // Authority changed while the write ran: queue the change rather than sync outputs.
  if (!isAuthorized()) {
    await reconcile(onRecordedButUnauthorized);
    return;
  }

  try {
    await syncOutputs();
  } catch (error) {
    reportError("sync", error);
  }
}
