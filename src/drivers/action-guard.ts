/**
 * Interception point for actions on the user's everyday browser. Every page
 * command of ExtensionDriver goes through ActionGuard before it is sent.
 */

export interface GuardedAction {
  /** Extension command, such as `click`, `fill`, `navigate` or `snapshot`. */
  action: string;
  /** Page the action applies to, or the target of a navigation. */
  url: string;
  params: Readonly<Record<string, unknown>>;
}

/** Returns the reason to refuse the action, or null to let it through. */
export type ActionInterceptor = (action: GuardedAction) => string | null | Promise<string | null>;

export class ActionGuard {
  private readonly interceptors: ActionInterceptor[];

  constructor(interceptors: ActionInterceptor[] = []) {
    this.interceptors = [...interceptors];
  }

  use(interceptor: ActionInterceptor): void {
    this.interceptors.push(interceptor);
  }

  isEmpty(): boolean {
    return this.interceptors.length === 0;
  }

  async check(action: GuardedAction): Promise<void> {
    for (const interceptor of this.interceptors) {
      const reason = await interceptor(action);
      if (reason !== null) {
        throw new Error(`Action "${action.action}" was blocked: ${reason}`);
      }
    }
  }
}

/** Refuse any action on the listed domains and their subdomains. */
export function blockDomains(domains: string[]): ActionInterceptor {
  const blocked = domains.map((domain) => domain.toLowerCase().replace(/^\*?\./, ''));
  return ({ url }) => {
    const hostname = URL.canParse(url) ? new URL(url).hostname.replace(/\.$/, '') : '';
    const match = blocked.find((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
    return match ? `${match} is listed in EXTENSION_BLOCKED_DOMAINS` : null;
  };
}

export function parseDomainList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((domain) => domain.trim())
    .filter((domain) => domain !== '');
}
