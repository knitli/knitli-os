import { useCallback, useEffect, useRef, useState } from 'react'
import { RpcPromise, RpcStub, RpcTarget } from 'capnweb'
import {
  ACCESS_CONFIRMATION_ERROR_CODES,
  createAccessConfirmationError,
  getAccessConfirmationErrorCode,
  isUrlId,
  type AuthenticatedApi,
  type WorkspaceMetadata,
  type ObserverAccountChoice,
  type ObserverBindingNeed,
  type ObserverConfigCallback,
  type Overseer,
} from '@gadgets/workshop-shared/api'
import { isConnectionPaused, subscribeConnectionPause } from './connectionPause'
import { reportIssue } from './errorReporting'
import { classifyRpcError, reportDoResetError } from './rpcErrors'
import { linkActionLog } from './useActions'
import { useDocumentTitle } from './useDocumentTitle'
import { rememberWorkspaceUrlId, workspaceIdOf } from './workspaceUrlIds'
import {
  classifyWorkspaceOpenFailure,
  type WorkspaceOpenFailureKind,
} from './components/WorkspaceOpenErrorPage'

const REOPEN_BACKOFF_MS = 1_000
const REOPEN_MAX_BACKOFF_MS = 60_000
const REOPEN_RETRIES_BEFORE_REPORT = 2

/** Floor between do-reset reopens, so an object that keeps resetting cannot drive a reopen loop. */
export const DO_RESET_REOPEN_INTERVAL_MS = 5000

/** How often a visible tab probes its open workspace, so a reset is noticed with no user action. */
export const WORKSPACE_HEARTBEAT_INTERVAL_MS = 30_000

/**
 * Wraps the workspace handle so a do-reset failure of any call made on it, from any component,
 * reaches `onReset`. A Durable Object reset leaves the browser↔Worker socket healthy, so the
 * reconnect path never runs and the handle stays bound to the dead instance, which no longer knows
 * our subscriptions (knitli-site#709). `onRpcBroken` sees a rejection without pulling the result,
 * so pipelined and unawaited calls behave exactly as before. Calls on stubs a call returns (such as
 * `getGadget()`) are not observed.
 *
 * Cap'n Web 0.12 moves a registration onto any stub a call returns and never drops it when that stub
 * is disposed, so the session keeps `observe` for as long as the socket lives. `release()` empties it,
 * so a replaced attempt leaves only an inert function behind, never its hooks and handles.
 */
function observeDoResets(stub: RpcStub<Overseer>, onReset: (error: unknown) => void) {
  let armed: ((error: unknown) => void) | null = onReset
  const observe = (error: unknown) => {
    if (armed && classifyRpcError(error) === 'do-reset') armed(error)
  }
  const observed = new Proxy(stub, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop)
      if (typeof prop !== 'string' || prop in RpcPromise.prototype || typeof value !== 'function') {
        return value
      }
      return new Proxy(value, {
        apply(method, thisArg, args) {
          const result = Reflect.apply(method, thisArg, args) as Partial<RpcPromise<unknown>>
          // Optional only for plain-object test fakes; capnweb always returns an RpcPromise.
          result?.onRpcBroken?.(observe)
          return result
        },
      })
    },
  })
  return { stub: observed, release: () => { armed = null } }
}

export type WorkspaceLoadError =
  | { kind: 'open'; failure: WorkspaceOpenFailureKind }
  | { kind: 'message'; message: string }

type ObserverConfigState = {
  needs: ObserverBindingNeed[]
  // What is being opened: the workspace, or one gadget of it.
  subject: 'workspace' | 'gadget'
  resolve: (choices: ObserverAccountChoice[]) => void
  reject: (error: unknown) => void
}

class ObserverConfigTarget extends RpcTarget implements ObserverConfigCallback {
  #request: (needs: ObserverBindingNeed[]) => Promise<ObserverAccountChoice[]>

  constructor(request: (needs: ObserverBindingNeed[]) => Promise<ObserverAccountChoice[]>) {
    super()
    this.#request = request
  }

  configure(needs: ObserverBindingNeed[]): Promise<ObserverAccountChoice[]> {
    return this.#request(needs)
  }
}

/**
 * What to tell someone whom observer verification kept out of a workspace or gadget, or null when
 * opening it failed for another reason.
 */
export function observerOpenFailureMessage(caught: unknown, subject: 'workspace' | 'gadget'): string | null {
  const message = caught instanceof Error ? caught.message : ''
  if (getAccessConfirmationErrorCode(caught) === ACCESS_CONFIRMATION_ERROR_CODES.cancelled) {
    return `To open this ${subject}, you must choose connected accounts for the services it uses.`
  }
  if (message.includes('permitted to observe') ||
      message.includes('no longer connected') ||
      message.includes('connect an account for every service')) {
    return message
  }
  return null
}

/**
 * What to open: a workspace, named as its address names it, by its id or its url id (see
 * workspaceUrlIds.ts), or one gadget alone, by its url id (see AuthenticatedApi.openGadget()).
 */
export type WorkspaceOpenTarget = { workspace: string } | { gadget: string }

type Options = {
  target: WorkspaceOpenTarget | undefined
  authenticatedApi: RpcStub<AuthenticatedApi>
  onMetadata: (metadata: WorkspaceMetadata) => void
  onShareKeyConsumed: () => void
  onInvalidShareKey: () => void
}

export function useWorkspaceOpen({
  target: wanted,
  authenticatedApi,
  onMetadata,
  onShareKeyConsumed,
  onInvalidShareKey,
}: Options) {
  const linked = wanted !== undefined && 'gadget' in wanted
  const named = wanted === undefined ? undefined : 'gadget' in wanted ? wanted.gadget : wanted.workspace
  // The name the workspace or gadget in the address was opened by. The address coming to name
  // the same workspace its other way, as it does once the session says its url id, is no reason
  // to open it again. A gadget's url id names no workspace, so a link is never so renamed.
  const [openedBy, setOpenedBy] = useState(named)
  // The workspace the session opened for `target` turned out to be of, and the url id it goes by
  // where the session said it.
  const [session, setSession] = useState<{ target: string; workspaceId: string; urlId?: string }>()
  // The workspace `name` names: as the open session says of itself, which holds once this browser
  // has forgotten it (another tab trimmed it, or signed out), else as this browser knows.
  const workspaceOf = (name: string) =>
    session !== undefined && session.target === openedBy &&
    (name === session.workspaceId || name === session.urlId)
      ? session.workspaceId
      : workspaceIdOf(name)
  const renamed = named !== undefined && openedBy !== undefined && named !== openedBy &&
    workspaceOf(named) !== undefined && workspaceOf(named) === workspaceOf(openedBy)
  if (named !== openedBy && !renamed) setOpenedBy(named)
  const target = renamed ? openedBy : named
  const [overseer, setOverseer] = useState<{ stub: RpcStub<Overseer> } | null>(null)
  const [metadata, setMetadata] = useState<WorkspaceMetadata | null>(null)
  const [error, setError] = useState<WorkspaceLoadError | null>(null)
  const [connectionLost, setConnectionLost] = useState(false)
  const [observerConfig, setObserverConfig] = useState<ObserverConfigState | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)
  const openWorkspaceIdRef = useRef<string | undefined>(undefined)
  const reopenFailuresRef = useRef(0)
  const pendingObserverRef = useRef<ObserverConfigState | null>(null)
  // Why the user cancelled the account prompt, when the modal knows the open cannot succeed.
  const observerCancelReasonRef = useRef<string | undefined>(undefined)
  const lastDoResetReopenRef = useRef(0)
  // A share link's key, taken from the address as the page opened, with what it was to open: kept,
  // there and here, until the server has answered for it, so that an open that reached no
  // workspace (a url id it found nothing for yet) is tried again with it, by Try again or by
  // reloading the page.
  const shareKeyRef = useRef<{ target: string; key: string } | undefined>(undefined)
  const callbacksRef = useRef({ onMetadata, onShareKeyConsumed, onInvalidShareKey })
  callbacksRef.current = { onMetadata, onShareKeyConsumed, onInvalidShareKey }

  useDocumentTitle(error ? '' : metadata?.title)

  // A callback routing the overseer's account prompts to the picker until `signal` aborts. Gadget
  // opens need one each, as a `subject: 'gadget'`, since a collaborator given individual gadgets is
  // verified per gadget. One prompt shows at a time: a newer one supersedes an unanswered one, whose
  // open then fails rather than holding the collaborator's admission open. Stable, as each gadget
  // open depends on it.
  const createObserverConfigCallback = useCallback((signal: AbortSignal, subject: ObserverConfigState['subject']) =>
    new RpcStub<ObserverConfigCallback>(new ObserverConfigTarget(needs =>
      new Promise<ObserverAccountChoice[]>((resolve, reject) => {
        if (signal.aborted) {
          reject(createAccessConfirmationError(ACCESS_CONFIRMATION_ERROR_CODES.notAsked))
          return
        }
        const settle = (finish: () => void) => {
          signal.removeEventListener('abort', onAbort)
          if (pendingObserverRef.current === request) {
            pendingObserverRef.current = null
            setObserverConfig(null)
          }
          finish()
        }
        const request: ObserverConfigState = {
          needs,
          subject,
          resolve: choices => settle(() => resolve(choices)),
          reject: observerError => settle(() => reject(observerError)),
        }
        const onAbort = () => request.reject(createAccessConfirmationError(ACCESS_CONFIRMATION_ERROR_CODES.notAsked))
        signal.addEventListener('abort', onAbort)
        pendingObserverRef.current?.reject(createAccessConfirmationError(ACCESS_CONFIRMATION_ERROR_CODES.notAsked))
        pendingObserverRef.current = request
        setObserverConfig(request)
      }))), [])

  useEffect(() => {
    let overseerStub: RpcStub<Overseer> | null = null
    let metadataSubscription: RpcStub<{}> | null = null
    let configureObservers: RpcStub<ObserverConfigCallback> | null = null
    let releaseResetObserver: (() => void) | null = null
    let cancelled = false
    let doResetReopen: ReturnType<typeof setTimeout> | undefined
    let heartbeat: ReturnType<typeof setInterval> | undefined
    let reopenTimer: ReturnType<typeof setTimeout> | undefined
    const abort = new AbortController()
    const hadOpenWorkspace = target !== undefined && openWorkspaceIdRef.current === target

    const disposeAttempt = () => {
      metadataSubscription?.[Symbol.dispose]()
      overseerStub?.[Symbol.dispose]()
      configureObservers?.[Symbol.dispose]()
      releaseResetObserver?.()
      releaseResetObserver = null
      metadataSubscription = null
      overseerStub = null
      configureObservers = null
    }
    // The key is used up: it leaves the address, unless something has taken it from there already.
    const consumeShareKey = () => {
      shareKeyRef.current = undefined
      if (window.location.hash.startsWith('#share=')) callbacksRef.current.onShareKeyConsumed()
    }

    const showTerminalError = (nextError: WorkspaceLoadError) => {
      disposeAttempt()
      openWorkspaceIdRef.current = undefined
      setOverseer(null)
      setMetadata(null)
      setConnectionLost(false)
      setError(nextError)
    }

    const load = async () => {
      if (!target) {
        showTerminalError({ kind: 'open', failure: 'not-found' })
        return
      }
      if (!hadOpenWorkspace) setError(null)

      try {
        const hash = window.location.hash
        if (hash.startsWith('#share=')) shareKeyRef.current = { target, key: hash.slice('#share='.length) }
        const shareKey = shareKeyRef.current?.target === target ? shareKeyRef.current.key : undefined

        let opened: RpcStub<Overseer>
        if (linked) {
          opened = authenticatedApi.openGadget(target, shareKey)
        } else {
          configureObservers = createObserverConfigCallback(abort.signal, 'workspace')
          opened = authenticatedApi.openWorkspace(target, shareKey, configureObservers)
        }

        // One reopen per opened handle, then a fresh open that replays state to the subscribers.
        const observed = observeDoResets(
          opened,
          resetError => {
            // No `cancelled` check: a replaced attempt has already released this observer.
            if (doResetReopen !== undefined) return
            reportDoResetError('workspace.reopen', resetError, { gadgetId: target })
            const wait = lastDoResetReopenRef.current + DO_RESET_REOPEN_INTERVAL_MS - Date.now()
            doResetReopen = setTimeout(() => {
              lastDoResetReopenRef.current = Date.now()
              setReloadNonce(value => value + 1)
            }, Math.max(0, wait))
          },
        )
        overseerStub = observed.stub
        releaseResetObserver = observed.release
        linkActionLog(overseerStub, target)
        setOverseer({ stub: overseerStub })

        const resolvedSubscription = await overseerStub.subscribeToMetadata((nextMetadata) => {
          if (cancelled) return
          // A session that builds says the workspace's url id, and one opened by a url id shows
          // which workspace that stands for.
          const urlId = nextMetadata.urlId ?? (!linked && isUrlId(target) ? target : undefined)
          if (urlId !== undefined) rememberWorkspaceUrlId(nextMetadata.id, urlId)
          setSession(previous => previous?.target === target && previous.workspaceId === nextMetadata.id &&
            previous.urlId === urlId ? previous : { target, workspaceId: nextMetadata.id, urlId })
          setMetadata(nextMetadata)
          callbacksRef.current.onMetadata(nextMetadata)
        })
        if (cancelled) {
          resolvedSubscription[Symbol.dispose]()
          return
        }
        metadataSubscription = resolvedSubscription

        // A reset reaches observeDoResets() only through a failing call, and a tab that just waits
        // makes none. getMetadata() is a side-effect-free read; a reset is reported by the observer,
        // and any other failure belongs to the paths that own it, so the probe stays silent.
        const probed = overseerStub
        heartbeat = setInterval(() => {
          if (!document.hidden && !isConnectionPaused()) probed.getMetadata().catch(() => {})
        }, WORKSPACE_HEARTBEAT_INTERVAL_MS)

        openWorkspaceIdRef.current = target
        consumeShareKey()
        reopenFailuresRef.current = 0
        setError(null)
        if (connectionLost) setConnectionLost(false)
      } catch (caught) {
        if (cancelled) return
        // A deliberate pause drops the socket under whatever this open was waiting on, so the
        // rejection describes the pause, not the workspace: no error page, no report. The re-render
        // that follows re-issues openWorkspace, which queues on the parked connection until resume.
        if (isConnectionPaused()) return
        console.error('Failed to load gadget:', caught)

        // TODO: Give invalid-share-key and observer failures stable codes so this remaining legacy
        // message classification can be removed.
        const message = caught instanceof Error ? caught.message : ''
        const invalidShareKey = message.includes('Invalid or expired share key')
        if (invalidShareKey) callbacksRef.current.onInvalidShareKey()
        const failure = classifyWorkspaceOpenFailure(caught)
        // A url id the server finds nothing for may be one just made (see openGadget()).
        const unfound = failure === 'not-found' && isUrlId(target)
        const observerFailure = observerOpenFailureMessage(caught, 'workspace')
        // The share key is used up by an answer about it: its own refusal, or any the workspace
        // gives once it has taken it. A failure that says nothing of it, as when the server could
        // not be asked or found nothing for a url id yet, leaves it for the next try.
        if (invalidShareKey || observerFailure !== null || (failure !== 'unexpected' && !unfound)) {
          consumeShareKey()
        }
        if (observerFailure !== null) {
          showTerminalError({
            kind: 'message',
            message: getAccessConfirmationErrorCode(caught) === ACCESS_CONFIRMATION_ERROR_CODES.cancelled
              ? observerCancelReasonRef.current ?? observerFailure
              : observerFailure,
          })
        } else {
          if (unfound) {
            showTerminalError({ kind: 'open', failure: 'link-not-found' })
          } else if (failure !== 'unexpected') {
            showTerminalError({ kind: 'open', failure })
          } else if (!hadOpenWorkspace) {
            reportIssue('gadget.load', caught, { gadgetId: target })
            showTerminalError({ kind: 'open', failure })
          } else {
            if (!connectionLost) setConnectionLost(true)
            // On a live connection nothing else replaces the stub that failed to reopen.
            // A socket that dropped mid-reopen is the connection manager's to recover, so it does
            // not count. Only a failure two retries have not cured is reported, and an expired
            // session never is.
            const errorClass = classifyRpcError(caught)
            const failures = errorClass === 'connection' ? 0 : reopenFailuresRef.current++
            if (failures === REOPEN_RETRIES_BEFORE_REPORT && errorClass !== 'auth') {
              reportIssue('gadget.reopen', caught, { severity: 'warning', gadgetId: target })
            }
            const backoff = Math.min(REOPEN_BACKOFF_MS * 2 ** failures, REOPEN_MAX_BACKOFF_MS)
            reopenTimer = setTimeout(
              () => setReloadNonce(value => value + 1), backoff * (0.85 + 0.3 * Math.random()))
          }
        }
      }
    }

    void load()
    return () => {
      cancelled = true
      clearTimeout(doResetReopen)
      clearInterval(heartbeat)
      clearTimeout(reopenTimer)
      abort.abort()
      disposeAttempt()
    }
  }, [target, linked, authenticatedApi, reloadNonce, createObserverConfigCallback])

  // An unanswered observer dialog is not work: the server is parked inside openWorkspace waiting on
  // this client, holding the workspace open, so the idle pause may land under it. Cancel the dialog
  // then, as its own Cancel button would; resuming re-opens the workspace, which asks again.
  useEffect(() => {
    if (!observerConfig) return
    return subscribeConnectionPause(() => {
      if (isConnectionPaused()) observerConfig.reject(createAccessConfirmationError(ACCESS_CONFIRMATION_ERROR_CODES.cancelled))
    })
  }, [observerConfig])

  return {
    overseer,
    metadata,
    // The id of the workspace the session is of, once it has said: what a link to one gadget, or
    // an address with a url id not seen before, doesn't say.
    workspaceId: session !== undefined && session.target === target ? session.workspaceId : undefined,
    error,
    connectionLost,
    observerConfig,
    createObserverConfigCallback,
    retry() {
      setError(null)
      setReloadNonce(value => value + 1)
    },
    cancelObserverConfig(reason?: string) {
      observerCancelReasonRef.current = reason
      observerConfig?.reject(createAccessConfirmationError(ACCESS_CONFIRMATION_ERROR_CODES.cancelled))
    },
    updateTitle(title: string) {
      setMetadata(previous => previous ? { ...previous, title } : null)
    },
  }
}
