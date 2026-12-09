/**
 * Local contract for the host's per-row Session slots.
 *
 * `@deepseek-ai/dsh-client-ui-workspace` is provided by the Harness browser
 * bundle rather than this package's dependency graph. Declaring the two list
 * seats here keeps the client compile-time typed without a runtime or peer
 * import; the host's own declaration is structurally identical.
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** Display-only decorations before the row's title. */
    'sidebar.session.row.leading': {
      kind: 'list'
      scope: 'root'
      inline: true
      owner: { readonly sessionId: SessionId }
    }
    /** A section of the row's hover card, mounted only while that card is open. */
    'sidebar.session.row.hover': {
      kind: 'list'
      scope: 'root'
      owner: { readonly sessionId: SessionId }
    }
  }
}

export {}
