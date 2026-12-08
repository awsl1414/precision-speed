import type { IdentityAction, IdentityCredential, IdentityFailure, IdentitySurface } from './contracts.ts'
import { authFailureMessage, loginRequirementMessage } from './copy.ts'

/**
 * 社区动作目录：读不需要登录，写需要登录。
 *
 * 页面不自己判断会话，只把「这个入口属于哪个动作」交给这里的声明。
 * `requiresAuth` 是声明的一部分，不按页面或构建推断，避免同一动作出现两种要求。
 */
export type GateOperation
  = | 'community.browse'
    | 'community.viewPost'
    | 'community.publishPost'
    | 'community.reply'
    | 'community.delete'
    | 'community.report'

interface OperationSpec {
  readonly requiresAuth: boolean
  /** 登录提示使用的身份动作键。读动作没有提示，因此缺省。 */
  readonly prompt?: IdentityAction
  /** 行内提示里的动作名，用于「需要登录后才能<动作>。」 */
  readonly label?: string
}

const operations = {
  'community.browse': { requiresAuth: false },
  'community.viewPost': { requiresAuth: false },
  'community.publishPost': { requiresAuth: true, prompt: 'publish-post', label: '发帖' },
  'community.reply': { requiresAuth: true, prompt: 'reply', label: '回复' },
  'community.delete': { requiresAuth: true, prompt: 'delete-community-content', label: '删除社区内容' },
  'community.report': { requiresAuth: true, prompt: 'report', label: '举报' },
} satisfies Record<GateOperation, OperationSpec>

export interface GateAction<Op extends GateOperation = GateOperation> {
  readonly op: Op
  readonly requiresAuth: boolean
  readonly prompt?: IdentityAction
  readonly label?: string
  readonly input?: unknown
}

/** 把动作名转成动作声明。`input` 只是随声明携带的业务输入，入口不看它。 */
export function declareAction<Op extends GateOperation>(op: Op, input?: unknown): GateAction<Op> {
  const spec: OperationSpec = operations[op]
  const action: { -readonly [K in keyof GateAction<Op>]: GateAction<Op>[K] } = { op, requiresAuth: spec.requiresAuth }
  if (spec.prompt) {
    action.prompt = spec.prompt
  }
  if (spec.label) {
    action.label = spec.label
  }
  if (input !== undefined) {
    action.input = input
  }
  return action
}

export function actionRequiresAuth(op: GateOperation): boolean {
  const spec: OperationSpec = operations[op]
  return spec.requiresAuth
}

export type GateOutcome<T = void>
  = | { readonly status: 'ready', readonly value: T, readonly credential: IdentityCredential | null }
    | { readonly status: 'cancelled' }
    | { readonly status: 'busy', readonly message: string }
    | { readonly status: 'failed', readonly message: string, readonly error: IdentityFailure }

export interface IdentityGate {
  readonly declare: typeof declareAction
  /**
   * 动作执行前检查登录要求。不需要登录、或已有会话时直接跑 `run`；
   * 没有会话时弹出该动作的登录提示，登录成功后继续跑 `run`。
   */
  readonly execute: <Op extends GateOperation, T>(
    action: GateAction<Op>,
    run: (credential: IdentityCredential | null) => Promise<T>,
  ) => Promise<GateOutcome<T>>
  /** 入口用的 `execute`：只判断能不能继续，不执行具体业务。 */
  readonly guard: (action: GateAction) => Promise<GateOutcome>
  /** 按动作名申明并执行，省去调用方先 `declare` 再 `execute` 的重复。 */
  readonly executeOperation: <Op extends GateOperation, T>(
    op: Op,
    run: (credential: IdentityCredential | null) => Promise<T>,
    input?: unknown,
  ) => Promise<GateOutcome<T>>
  /** 按动作名申明并只做登录取舍判断。入口（按钮）用这个。 */
  readonly guardOperation: (op: GateOperation) => Promise<GateOutcome>
}

const busyMessage = '另一项操作正在确认，请稍后重试。'

function failed(message: string, error: IdentityFailure): GateOutcome<never> {
  return { status: 'failed', message, error }
}

const authRequired: IdentityFailure = { code: 'AUTH_REQUIRED', retryable: false }

/**
 * 单一登录拦截点。判定顺序固定为：
 *
 * 1. 声明不需要登录 → 直接执行，不读会话、不弹提示。
 * 2. 已有会话 → 直接执行。`currentCredential()` 是同步投影读取，不发请求，
 *    因此已登录路径不会因为这一层多一次网络请求。
 * 3. 没有会话 → `ensureSession` 弹登录。登录成功后 `ensureSession` 返回
 *    `confirm-again`（登录只回到确认界面），这里重读凭据并继续原动作，
 *    用户不需要把同一次点击再做一遍。
 *
 * 不要用 `ensureSession` 代替第 2 步：成员会话下它会顺带读 `me/context`，
 * 把「点一下按钮」变成一次请求。
 */
export function createIdentityGate(identity: IdentitySurface): IdentityGate {
  function messageOf(action: GateAction): string {
    return action.label ? loginRequirementMessage(action.label) : '需要登录后才能继续这项操作。'
  }

  async function execute<Op extends GateOperation, T>(
    action: GateAction<Op>,
    run: (credential: IdentityCredential | null) => Promise<T>,
  ): Promise<GateOutcome<T>> {
    if (!action.requiresAuth) {
      return { status: 'ready', value: await run(null), credential: null }
    }
    const current = identity.currentCredential()
    if (current) {
      return { status: 'ready', value: await run(current), credential: current }
    }
    const prompt = action.prompt
    if (!prompt) {
      return failed(messageOf(action), authRequired)
    }
    const access = await identity.ensureSession(prompt)
    if (access.status === 'ready') {
      return { status: 'ready', value: await run(access.credential), credential: access.credential }
    }
    if (access.status === 'confirm-again') {
      // 登录已完成，会话新鲜度以投影为准；拿不到凭据说明会话在提示关闭时又换了，按过期处理。
      const credential = identity.currentCredential()
      if (!credential) {
        return failed(authFailureMessage(authRequired), authRequired)
      }
      return { status: 'ready', value: await run(credential), credential }
    }
    if (access.status === 'failed') {
      // 登录没走成。会话过期与「网络失败无法核验」分开说。
      return failed(authFailureMessage(access.error), access.error)
    }
    if (access.status === 'cancelled') {
      return { status: 'cancelled' }
    }
    return { status: 'busy', message: busyMessage }
  }

  async function guard(action: GateAction): Promise<GateOutcome> {
    return execute<GateOperation, void>(action, async () => undefined)
  }

  async function executeOperation<Op extends GateOperation, T>(
    op: Op,
    run: (credential: IdentityCredential | null) => Promise<T>,
    input?: unknown,
  ): Promise<GateOutcome<T>> {
    return execute(declareAction(op, input), run)
  }

  async function guardOperation(op: GateOperation): Promise<GateOutcome> {
    return guard(declareAction(op))
  }

  return { declare: declareAction, execute, guard, executeOperation, guardOperation }
}
