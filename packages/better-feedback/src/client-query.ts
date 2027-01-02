/* oxlint-disable typescript/no-unsafe-type-assertion -- Better Auth client plugins require type-only server plugin inference and BetterFetch wrapper adaptation. */
import type { BetterAuthPlugin } from 'better-auth'
import type { BetterAuthClientPlugin, BetterFetch, ClientStore } from 'better-auth/client'
import { atom, onSet, onStart, onStop } from 'nanostores'
import type { ReadableAtom } from 'nanostores'

import { buildFeedbackListQuery } from './client-helpers'
import type { FeedbackError, FeedbackFriendlyListQuery } from './client-helpers'
import type { feedback } from './index'
import type { FeedbackDefinition, FeedbackDefinitions, FeedbackListResult } from './types'

export type FeedbackQueryOptions = {
    auth?: 'required' | 'optional' | undefined
}

export type FeedbackListQueryState<D extends FeedbackDefinition = FeedbackDefinition, K extends string = string> = {
    data: FeedbackListResult<Record<K, D>> | null
    error: FeedbackError | null
    isPending: boolean
    isRefetching: boolean
    refetch: () => Promise<void>
}

export type FeedbackListQueryView<D extends FeedbackDefinition = FeedbackDefinition, K extends string = string> = {
    readonly list: ReadableAtom<FeedbackListQueryState<D, K>>
    readonly hasPrev: boolean
    readonly refetch: () => Promise<void>
    readonly setQuery: (next: FeedbackFriendlyListQuery<D>) => Promise<void>
    readonly nextPage: () => Promise<void>
    readonly prevPage: () => Promise<void>
    readonly resetPage: () => Promise<void>
    readonly dispose: () => void
}

type DefaultAuth = {
    options: {
        plugins: readonly [ReturnType<typeof feedback>]
    }
}

type ServerPlugin<A extends { options: { plugins?: readonly BetterAuthPlugin[] | undefined } }> = Extract<
    NonNullable<A['options']['plugins']>[number],
    { id: 'feedback' }
>

type ServerModels<A extends { options: { plugins?: readonly BetterAuthPlugin[] | undefined } }> =
    ServerPlugin<A> extends { options: { models: infer M extends FeedbackDefinitions } } ? M : FeedbackDefinitions

const feedbackMutationPattern = /^\/feedback\/(?:[a-z][a-z0-9-]*\/)?(?:create|update|transition|delete|bulk)$/u

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object'
}

function normalizeQueryError(error: unknown): FeedbackError {
    if (isRecord(error)) {
        const normalized: FeedbackError = {}
        if ('code' in error && typeof error.code === 'string') normalized.code = error.code
        if ('message' in error && typeof error.message === 'string') normalized.message = error.message
        if ('status' in error && typeof error.status === 'number') normalized.status = error.status
        if ('statusText' in error && typeof error.statusText === 'string') normalized.statusText = error.statusText
        if (Object.keys(normalized).length > 0) return normalized
    }
    return {
        code: 'FEEDBACK_QUERY_FAILED',
        message: error instanceof Error ? error.message : 'Feedback list query failed',
    }
}

type SessionState = {
    hasSession: boolean
    isPending: boolean
    userId: string | null
    sessionId: string | null
    authKey: string | null
}

function parseSessionState(state: unknown): SessionState {
    if (!isRecord(state)) {
        return { hasSession: false, isPending: false, userId: null, sessionId: null, authKey: null }
    }
    const isPending = state.isPending === true
    const data = state.data
    if (isRecord(data)) {
        const userId = isRecord(data.user) && typeof data.user.id === 'string' ? data.user.id : null
        const sessionId = isRecord(data.session) && typeof data.session.id === 'string' ? data.session.id : null
        return {
            hasSession: true,
            isPending,
            userId,
            sessionId,
            authKey: `${userId ?? ''}\0${sessionId ?? ''}`,
        }
    }
    return { hasSession: false, isPending, userId: null, sessionId: null, authKey: null }
}

function readAtomSnapshot(target: { get: () => unknown; value?: unknown } | undefined): unknown {
    if (!target) return undefined
    return 'value' in target ? target.value : target.get()
}

function readSessionState(sessionAtom: { get: () => unknown; value?: unknown } | undefined): SessionState {
    return parseSessionState(readAtomSnapshot(sessionAtom))
}

/** Reactive Nanostores list query plugin for Better Auth clients. */
export function feedbackQueryClient<
    A extends { options: { plugins?: readonly BetterAuthPlugin[] | undefined } } = DefaultAuth,
>(): {
    id: 'feedback-query'
    getAtoms: NonNullable<BetterAuthClientPlugin['getAtoms']>
    getActions: (
        $fetch: BetterFetch,
        $store: ClientStore,
    ) => {
        feedbackQuery: {
            createListQuery: <K extends keyof ServerModels<A> & string>(
                model: K,
                query?: FeedbackFriendlyListQuery<ServerModels<A>[K]>,
                options?: FeedbackQueryOptions,
            ) => FeedbackListQueryView<ServerModels<A>[K], K>
        }
    }
    atomListeners: NonNullable<BetterAuthClientPlugin['atomListeners']>
} {
    return {
        id: 'feedback-query',
        getAtoms() {
            return {
                $feedbackSignal: atom(false),
            }
        },
        atomListeners: [
            {
                matcher(path) {
                    return feedbackMutationPattern.test(path)
                },
                signal: '$feedbackSignal',
            },
        ],
        getActions($fetch, $store) {
            const feedbackSignal = $store.atoms.$feedbackSignal
            const sessionAtom = $store.atoms.session
            const sessionSignal = $store.atoms.$sessionSignal

            function createListQuery<K extends keyof ServerModels<A> & string>(
                model: K,
                initialQuery?: FeedbackFriendlyListQuery<ServerModels<A>[K]>,
                options?: FeedbackQueryOptions,
            ): FeedbackListQueryView<ServerModels<A>[K], K> {
                type D = ServerModels<A>[K]
                type State = FeedbackListQueryState<D, K>
                const authMode = options?.auth ?? 'required'
                let currentQuery: FeedbackFriendlyListQuery<D> = initialQuery ? { ...initialQuery } : {}
                let cursorHistory: (string | null | undefined)[] = []
                let disposed = false
                let epoch = 0
                let revision = 0
                let lastFetchEpoch = -1
                let mountToken = 0
                let activeController: AbortController | null = null
                let cleanupListeners: (() => void) | null = null
                let mounted = false
                let staleUnmountedSession = false
                let lastAuth = readSessionState(sessionAtom)

                const resetSessionScope = (pending: boolean) => {
                    epoch++
                    cursorHistory = []
                    currentQuery = { ...currentQuery, cursor: initialQuery?.cursor }
                    activeController?.abort()
                    activeController = null
                    setState({
                        data: null,
                        error: null,
                        isPending: pending,
                        isRefetching: false,
                        refetch,
                    })
                }

                const syncSessionBoundary = (nextAuth: SessionState = readSessionState(sessionAtom)): boolean => {
                    const authChanged = nextAuth.authKey !== lastAuth.authKey
                    const pendingChanged =
                        authMode === 'required' &&
                        !nextAuth.hasSession &&
                        (lastAuth.hasSession || lastAuth.isPending !== nextAuth.isPending)
                    if (!authChanged && !pendingChanged) return false
                    lastAuth = nextAuth
                    if (authMode === 'required') {
                        if (!nextAuth.hasSession) {
                            resetSessionScope(nextAuth.isPending)
                            return false
                        }
                        resetSessionScope(true)
                        return true
                    }
                    resetSessionScope(true)
                    return true
                }

                const hasSessionError = () => {
                    const state = readAtomSnapshot(sessionAtom)
                    return isRecord(state) && state.error !== null && state.error !== undefined
                }

                const canFetch = () => {
                    if (disposed || staleUnmountedSession) return false
                    syncSessionBoundary()
                    if (authMode === 'optional') return true
                    return lastAuth.hasSession
                }

                const refetch = async (): Promise<void> => {
                    if (disposed) return
                    if (staleUnmountedSession) {
                        const refreshEpoch = epoch
                        const snapshot = readAtomSnapshot(sessionAtom)
                        const currentSession = isRecord(snapshot)
                            ? (snapshot as { refetch?: (() => Promise<void>) | undefined })
                            : undefined
                        if (typeof currentSession?.refetch === 'function') {
                            try {
                                await currentSession.refetch()
                                if (!disposed && epoch === refreshEpoch && !hasSessionError()) {
                                    staleUnmountedSession = false
                                }
                            } catch {
                                // Fail closed when refreshing a stale unmounted session fails.
                            }
                        } else if (!hasSessionError()) {
                            staleUnmountedSession = false
                        }
                    }
                    if (disposed) return
                    if (!canFetch()) {
                        const sess = readSessionState(sessionAtom)
                        if (!staleUnmountedSession) lastAuth = sess
                        setState({
                            data: null,
                            error: null,
                            isPending: sess.isPending,
                            isRefetching: false,
                            refetch,
                        })
                        return
                    }
                    const requestEpoch = epoch
                    const requestRevision = ++revision
                    lastFetchEpoch = requestEpoch
                    activeController?.abort()
                    const controller = new AbortController()
                    activeController = controller
                    const isStale = () => disposed || requestEpoch !== epoch || requestRevision !== revision
                    try {
                        await ($fetch as (u: string, o?: unknown) => Promise<unknown>)('/feedback/list', {
                            method: 'POST',
                            body: {
                                model,
                                ...buildFeedbackListQuery(currentQuery),
                            },
                            signal: controller.signal,
                            onRequest() {
                                if (isStale()) return
                                setState({
                                    ...currentState,
                                    isPending: currentState.data === null,
                                    isRefetching: true,
                                    error: null,
                                    refetch,
                                })
                            },
                            onSuccess(ctx: { data: unknown }) {
                                if (isStale()) return
                                setState({
                                    data: (ctx.data ?? null) as FeedbackListResult<Record<K, D>> | null,
                                    error: null,
                                    isPending: false,
                                    isRefetching: false,
                                    refetch,
                                })
                            },
                            onError(ctx: { error: unknown }) {
                                if (isStale()) return
                                const normalized = normalizeQueryError(ctx.error)
                                setState({
                                    data: normalized.status === 401 ? null : currentState.data,
                                    error: normalized,
                                    isPending: false,
                                    isRefetching: false,
                                    refetch,
                                })
                            },
                        })
                    } catch (error) {
                        if (!isStale()) {
                            const normalized = normalizeQueryError(error)
                            setState({
                                data: normalized.status === 401 ? null : currentState.data,
                                error: normalized,
                                isPending: false,
                                isRefetching: false,
                                refetch,
                            })
                        }
                    } finally {
                        if (activeController === controller) activeController = null
                    }
                }

                const initialSession = lastAuth
                let currentState: State = {
                    data: null,
                    error: null,
                    isPending: authMode === 'optional' || initialSession.hasSession || initialSession.isPending,
                    isRefetching: false,
                    refetch,
                }
                const list = atom<State>(currentState)
                const setState = (next: State) => {
                    currentState = next
                    list.set(next)
                }

                const unsubSessionSet =
                    sessionAtom && 'set' in sessionAtom && typeof sessionAtom.set === 'function'
                        ? onSet(sessionAtom as Parameters<typeof onSet>[0], ({ newValue }) => {
                              if (disposed) return
                              const isPending = isRecord(newValue) && newValue.isPending === true
                              const isRefetching = isRecord(newValue) && newValue.isRefetching === true
                              const hasError =
                                  isRecord(newValue) && newValue.error !== null && newValue.error !== undefined
                              if (isRefetching || hasError) return
                              if (isPending) {
                                  if (!mounted) {
                                      const nextAuth = parseSessionState(newValue)
                                      if (nextAuth.authKey !== lastAuth.authKey) {
                                          syncSessionBoundary(nextAuth)
                                      }
                                  }
                                  return
                              }
                              staleUnmountedSession = false
                              if (mounted) return
                              syncSessionBoundary(parseSessionState(newValue))
                          })
                        : undefined

                const handleSessionSignal = () => {
                    if (disposed) return
                    staleUnmountedSession = true
                    const nextAuth = readSessionState(sessionAtom)
                    lastAuth = { ...nextAuth, authKey: '\0stale\0' }
                    resetSessionScope(authMode === 'optional' || nextAuth.hasSession || nextAuth.isPending)
                }

                let unsubSessionSignal: (() => void) | undefined
                if (sessionSignal && typeof sessionSignal.listen === 'function') {
                    unsubSessionSignal = sessionSignal.listen(handleSessionSignal)
                } else if (typeof $store.listen === 'function') {
                    let initializedSessionSignal = false
                    $store.listen('$sessionSignal', () => {
                        if (!initializedSessionSignal) {
                            initializedSessionSignal = true
                            return
                        }
                        handleSessionSignal()
                    })
                }

                const unsubStart = onStart(list, () => {
                    if (disposed) return
                    syncSessionBoundary()
                    const token = ++mountToken
                    const mountedRevision = revision
                    const mountedFeedbackSignal = readAtomSnapshot(feedbackSignal)
                    queueMicrotask(() => {
                        if (disposed || token !== mountToken || list.lc === 0) return
                        mounted = true
                        const unsubSignal = feedbackSignal?.listen(() => {
                            if (!disposed && list.lc > 0 && (staleUnmountedSession || canFetch())) {
                                void refetch()
                            }
                        })
                        const unsubSession = sessionAtom?.listen(() => {
                            if (disposed) return
                            const snapshot = readAtomSnapshot(sessionAtom)
                            const nextAuth = parseSessionState(snapshot)
                            const isRefetching = isRecord(snapshot) && snapshot.isRefetching === true
                            const sessionError = hasSessionError()
                            if (
                                (staleUnmountedSession && (nextAuth.isPending || isRefetching || sessionError)) ||
                                (isRefetching && nextAuth.authKey === lastAuth.authKey)
                            ) {
                                return
                            }
                            if (!sessionError) staleUnmountedSession = false
                            if (syncSessionBoundary(nextAuth) && canFetch()) {
                                void refetch()
                            }
                        })
                        cleanupListeners = () => {
                            mounted = false
                            unsubSignal?.()
                            unsubSession?.()
                            cleanupListeners = null
                        }
                        const needsFetch =
                            revision === mountedRevision ||
                            lastFetchEpoch !== epoch ||
                            readAtomSnapshot(feedbackSignal) !== mountedFeedbackSignal
                        if (needsFetch && (staleUnmountedSession || canFetch())) {
                            void refetch()
                        }
                    })
                })

                const unsubStop = onStop(list, () => {
                    mountToken++
                    cleanupListeners?.()
                })

                return {
                    list,
                    get hasPrev() {
                        return cursorHistory.length > 0
                    },
                    refetch,
                    async setQuery(next) {
                        if (disposed) return
                        epoch++
                        cursorHistory = []
                        currentQuery = {
                            ...currentQuery,
                            ...next,
                            cursor: Object.hasOwn(next, 'cursor') ? next.cursor : undefined,
                        }
                        await refetch()
                    },
                    async nextPage() {
                        if (disposed) return
                        const currentData = currentState.data
                        if (!currentData?.hasMore || !currentData.nextCursor) return
                        epoch++
                        cursorHistory.push(currentQuery.cursor)
                        currentQuery = {
                            ...currentQuery,
                            cursor: currentData.nextCursor,
                        }
                        await refetch()
                    },
                    async prevPage() {
                        if (disposed || cursorHistory.length === 0) return
                        epoch++
                        const prevCursor = cursorHistory.pop()
                        currentQuery = {
                            ...currentQuery,
                            cursor: prevCursor,
                        }
                        await refetch()
                    },
                    async resetPage() {
                        if (disposed) return
                        epoch++
                        cursorHistory = []
                        currentQuery = {
                            ...currentQuery,
                            cursor: undefined,
                        }
                        await refetch()
                    },
                    dispose() {
                        if (disposed) return
                        disposed = true
                        mountToken++
                        epoch++
                        cursorHistory = []
                        activeController?.abort()
                        activeController = null
                        unsubStart()
                        unsubStop()
                        unsubSessionSignal?.()
                        unsubSessionSet?.()
                        cleanupListeners?.()
                        setState({
                            ...currentState,
                            isPending: false,
                            isRefetching: false,
                        })
                    },
                }
            }

            return {
                feedbackQuery: {
                    createListQuery,
                },
            }
        },
    } satisfies BetterAuthClientPlugin
}
