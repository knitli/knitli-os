import { useCallback, useEffect, useRef, useState } from 'react'
<<<<<<< HEAD
import { RpcPromise, RpcStub, RpcTarget } from 'capnweb'
import type {
  AuthenticatedApi,
  WorkspaceMetadata,
  ObserverAccountChoice,
  ObserverBindingNeed,
  ObserverConfigCallback,
  Overseer,
=======
import { RpcStub, RpcTarget } from 'capnweb'
import {
  ACCESS_CONFIRMATION_ERROR_CODES,
  createAccessConfirmationError,
  getAccessConfirmationErrorCode,
  type AuthenticatedApi,
  type WorkspaceMetadata,
  type ObserverAccountChoice,
  type ObserverBindingNeed,
  type ObserverConfigCallback,
  type Overseer,
>>>>>>> foundation/main
} from '@gadgets/workshop-shared/api'
import { isConnectionPaused, subscribeConnectionPause } from './connectionPause'
import { reportIssue } from './errorReporting'
import { classifyRpcError, reportDoResetError } from './rpcErrors'
import { linkActionLog } from './useActions'
import { useDocumentTitle } from './useDocumentTitle'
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

type Options = {
  id: string | undefined
  authenticatedApi: RpcStub<AuthenticatedApi>
  onMetadata: (metadata: WorkspaceMetadata) => void
  onShareKeyConsumed: () => void
  onInvalidShareKey: () => void
}

export function useWorkspaceOpen({
  id,
  authenticatedApi,
  onMetadata,
  onShareKeyConsumed,
  onInvalidShareKey,
}: Options) {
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
    const hadOpenWorkspace = id !== undefined && openWorkspaceIdRef.current === id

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

    const showTerminalError = (nextError: WorkspaceLoadError) => {
      disposeAttempt()
      openWorkspaceIdRef.current = undefined
      setOverseer(null)
      setMetadata(null)
      setConnectionLost(false)
      setError(nextError)
    }

    const load = async () => {
      if (!id) {
        showTerminalError({ kind: 'open', failure: 'not-found' })
        return
      }
      if (!hadOpenWorkspace) setError(null)

      try {
        const hash = window.location.hash
        const shareKey = hash.startsWith('#share=') ? hash.slice('#share='.length) : undefined
        if (shareKey) callbacksRef.current.onShareKeyConsumed()

        configureObservers = createObserverConfigCallback(abort.signal, 'workspace')

        // One reopen per opened handle, then a fresh open that replays state to the subscribers.
        const observed = observeDoResets(
          authenticatedApi.openWorkspace(id, shareKey, configureObservers),
          resetError => {
            // No `cancelled` check: a replaced attempt has already released this observer.
            if (doResetReopen !== undefined) return
            reportDoResetError('workspace.reopen', resetError, { gadgetId: id })
            const wait = lastDoResetReopenRef.current + DO_RESET_REOPEN_INTERVAL_MS - Date.now()
            doResetReopen = setTimeout(() => {
              lastDoResetReopenRef.current = Date.now()
              setReloadNonce(value => value + 1)
            }, Math.max(0, wait))
          },
        )
        overseerStub = observed.stub
        releaseResetObserver = observed.release
        linkActionLog(overseerStub, id)
        setOverseer({ stub: overseerStub })

        const resolvedSubscription = await overseerStub.subscribeToMetadata((nextMetadata) => {
          if (cancelled) return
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

        openWorkspaceIdRef.current = id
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
        if (message.includes('Invalid or expired share key')) {
          callbacksRef.current.onInvalidShareKey()
        }
        const observerFailure = observerOpenFailureMessage(caught, 'workspace')
        if (observerFailure !== null) {
          showTerminalError({
            kind: 'message',
            message: caught instanceof Error && caught.message.includes(OBSERVER_CANCELLED)
              ? observerCancelReasonRef.current ?? observerFailure
              : observerFailure,
          })
        } else {
          const failure = classifyWorkspaceOpenFailure(caught)
          if (failure !== 'unexpected') {
            showTerminalError({ kind: 'open', failure })
          } else if (!hadOpenWorkspace) {
            reportIssue('gadget.load', caught, { gadgetId: id })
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
              reportIssue('gadget.reopen', caught, { severity: 'warning', gadgetId: id })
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
  }, [id, authenticatedApi, reloadNonce, createObserverConfigCallback])

  // An unanswered observer dialog is not work: the server is parked inside openWorkspace waiting on
  // this client, holding the workspace open, so the idle pause may land under it. Cancel the dialog
  // then, as its own Cancel button would; resuming re-opens the workspace, which asks again.
  useEffect(() => {
    if (!observerConfig) return
    return subscribeConnectionPause(() => {
      if (isConnectionPaused()) observerConfig.reject(new Error(OBSERVER_CANCELLED))
    })
  }, [observerConfig])

  return {
    overseer,
    metadata,
    error,
    connectionLost,
    observerConfig,
    createObserverConfigCallback,
    retry() {
      setError(null)
      setReloadNonce(value => value + 1)
    },
<<<<<<< HEAD
    cancelObserverConfig(reason?: string) {
      observerCancelReasonRef.current = reason
      observerConfig?.reject(new Error(OBSERVER_CANCELLED))
=======
    cancelObserverConfig() {
      observerConfig?.reject(createAccessConfirmationError(ACCESS_CONFIRMATION_ERROR_CODES.cancelled))
>>>>>>> foundation/main
    },
    updateTitle(title: string) {
      setMetadata(previous => previous ? { ...previous, title } : null)
    },
  }
}
