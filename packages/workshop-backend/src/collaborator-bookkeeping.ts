/**
 * Runs a collaborator's open bookkeeping (listing the gadget on their home page, then sending
 * its outputs) with authority rechecked at every remote-call boundary. `isAuthorized` must be
 * synchronous, so no listing write or output sync follows an asynchronous gap without a fresh
 * decision. Once a write has been attempted and authority has changed, `reconcileRevokedListing`
 * runs, since the write's completion can be ambiguous (it may have created the listing).
 */
export async function runAuthorizedCollaboratorBookkeeping<OwnerProfile>({
  resolveOwnerProfile,
  isAuthorized,
  recordSharedWorkspaceOpen,
  reconcileRevokedListing,
  syncOutputs,
  reportError,
}: {
  resolveOwnerProfile: () => Promise<OwnerProfile>;
  isAuthorized: () => boolean;
  recordSharedWorkspaceOpen: (ownerProfile: OwnerProfile) => Promise<void>;
  reconcileRevokedListing: () => Promise<void>;
  syncOutputs: () => Promise<void>;
  reportError: (operation: "record" | "reconcile" | "sync", error: unknown) => void;
}): Promise<void> {
  const reconcile = async (): Promise<void> => {
    try {
      await reconcileRevokedListing();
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
    if (!isAuthorized()) await reconcile();
    return;
  }

  // Authority changed while the write ran: reconcile the listing rather than sync outputs.
  if (!isAuthorized()) {
    await reconcile();
    return;
  }

  try {
    await syncOutputs();
  } catch (error) {
    reportError("sync", error);
  }
}
