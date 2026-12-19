/**
 * Fork: a collaborator's open bookkeeping, run detached from the open itself: list the gadget on
 * their home page, catch them up, and keep that consistent with their access while it changes.
 * The authority rechecks and recovery decisions live here; upstream's open calls this once.
 */
import type { CollaboratorRole } from "@gadgets/workshop-shared/api";
import type { OverseerImplHost as OverseerImpl } from "../overseer";
import type { SharingManager } from "../sharing";
import { retryOnDoReset } from "../do-retry";
import { runAuthorizedCollaboratorBookkeeping } from "./collaborator-bookkeeping";

/** The collaborator's own user DO, as the open reads it. */
type UserStub = ReturnType<OverseerImpl["wrapUserDo"]>;

/**
 * Lists the gadget on a collaborator's home page and catches them up, rechecking their access
 * around each remote call (see runAuthorizedCollaboratorBookkeeping).
 * @param args.impl the overseer implementation that owns the workspace state read here.
 * @param args.clientUser the collaborator's user DO, which records the listing.
 * @param args.sharing the workspace's sharing manager, as the open read it.
 * @param args.profileId the collaborator's profile id; @param args.userId their user id.
 */
export function openCollaboratorBookkeeping({ impl, clientUser, sharing, profileId, userId }: {
  impl: OverseerImpl;
  clientUser: UserStub;
  sharing: SharingManager;
  profileId: string;
  userId: string;
}): Promise<void> {
  const gadgetId = impl.ctx.id.toString();
  // The role the listing write was made for, once one was attempted.
  let recorded: CollaboratorRole | null = null;
  let seeded = false;
  // Admitted while access exists, and once a write has been attempted, still at the role it was
  // written for: a narrowing before the write is recorded as it stands (upstream's behaviour).
  const admitted = (): boolean => !impl.storage.deleting.get() && !!impl.ownerId &&
    !impl.isRevocationPaused() && !impl.isWorkspaceSharingProhibited() &&
    (recorded === null ? sharing.getEffectiveAccess(profileId) !== undefined
      : sharing.getEffectiveAccess(profileId)?.role === recorded);
  return runAuthorizedCollaboratorBookkeeping({
    resolveOwnerProfile: () => retryOnDoReset(() => impl.ownerUserDo().whoami(), impl.logger),
    isAuthorized: admitted,
    recordSharedWorkspaceOpen: async (ownerProfile) => {
      // Initial admission skips earlier alerts. Carry the timeline boundaries in this existing
      // callback so the User DO can initialize under its thread mutex without another RPC.
      // The starting points carry chat heads, so they are chat state: read with the readers that
      // cover them, and sent only if mayReadChatState() admits the collaborator through them
      // ("build" only prunes). Withheld (null), the listing is recorded without them, and a later
      // open seeds them.
      const roleAtStart = sharing.getEffectiveAccess(profileId)?.role ?? null;
      let notificationBaselines = roleAtStart !== "build" ? null : [...impl.storage.chatMeta.list()]
        .filter(meta => {
          const participants = impl.storage.nextChatSequences.get(meta.id)?.notificationParticipants;
          return participants === undefined || participants.includes(profileId);
        })
        .map(meta => ({
          chatId: meta.id, notifiedThroughSequence: impl.nextChatSequencePeek(meta.id) - 1,
          head: impl.chatHead(meta.id),
          headUpdatedAt: impl.chatHeadUpdatedAt(meta),
          hasParticipated: impl.chatParticipationDefault(meta.id),
          readThroughVisibleSequence: impl.storage.nextChatSequences.get(meta.id)?.visibleThroughSequence ?? 0,
        }));
      if (notificationBaselines) {
        try {
          if (!await impl.mayReadChatState(userId, profileId, impl.chatStateReaders(sharing))) {
            notificationBaselines = null;
          }
        } catch (error) {
          notificationBaselines = null;
          impl.logger.warn("withheld chat state from a shared gadget open", {
            event: "shared.gadget.open.admission.failed", gadgetId, error,
          });
        }
      }
      // The role recorded is the one current now, after the check's awaits.
      const current = sharing.getEffectiveAccess(profileId)?.role ?? null;
      if (current === null || !admitted()) return;
      // A chat deleted during the check is dropped, its starting point not read again.
      const seed = current !== "build" ? null :
        notificationBaselines?.filter(({ chatId }) => impl.storage.chatMeta.get(chatId)) ?? null;
      recorded = current;
      // Through a stub of its own: one a reset broke during admission would fail this write.
      await impl.users.get(clientUser.id).recordSharedWorkspaceOpen(gadgetId, impl.storage.title.get(),
        ownerProfile, current, seed, impl.storage.listingRev.get());
      seeded = seed !== null;
    },
    // Upstream's resync, then its late-role requeue: the User DO applies a journaled change to the
    // listing it has, and a removal delivered before the listing existed is a no-op.
    onRecordedButUnauthorized: async () => {
      impl.resyncListingTo(userId, profileId);
      const now = sharing.getEffectiveAccess(profileId)?.role ?? null;
      if (recorded !== null && now !== recorded) impl.queueCollaboratorRole(userId, profileId, now);
    },
    // A failed write's completion is unknown, so it may have created the listing: forget it, or correct its role.
    reconcileAmbiguousListing: async () => {
      const now = sharing.getEffectiveAccess(profileId)?.role ?? null;
      if (now === null || impl.isWorkspaceSharingProhibited()) await clientUser.forgetSharedWorkspace(gadgetId);
      else await clientUser.updateSharedWorkspaceRole(gadgetId, now);
    },
    syncOutputs: async () => {
      // Catch up whatever happened while they were away, once listed (their User DO ignores a
      // listing it doesn't have), their outputs as their access stands when sent.
      impl.resyncListingTo(userId, profileId);
      // A chat that asked them for a decision without enrolling them is outside the starting
      // points; its head may have changed while their chat state was withheld, so send it again,
      // head only, as a change of what it waits on is (see deliverDirtyChats()).
      if (seeded) {
        for (const counter of impl.storage.nextChatSequences.list()) {
          if (counter.askedUsers?.includes(userId) && counter.notificationParticipants !== undefined &&
              !counter.notificationParticipants.includes(profileId) &&
              impl.storage.chatMeta.get(counter.chatId)) {
            impl.queueChatRecipient(counter.chatId, userId, { headState: true });
          }
        }
      }
    },
    reportError: (operation, error) => {
      impl.logger.warn(`failed shared gadget open ${operation}`, {
        event: `shared.gadget.open.${operation}.failed`, gadgetId, error,
      });
    },
  });
}
