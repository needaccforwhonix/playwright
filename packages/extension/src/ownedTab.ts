/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */


import type { ClientSession } from './clientSession';

const NON_DEBUGGABLE_SCHEMES = ['chrome:', 'edge:', 'devtools:'];

export function isDebuggableUrl(url: string | undefined): boolean {
  return !NON_DEBUGGABLE_SCHEMES.some(scheme => url?.startsWith(scheme));
}

export class OwnedTab {
  readonly tabId: number;
  readonly session: ClientSession;
  private _announced: boolean;
  private _attached = false;
  private _disposed = false;
  // True when Chrome refused to detach the debugger.
  private _debuggerStayed = false;
  // The protocol version of the last attach from the client.
  private _requiredVersion: string | undefined;
  private _lastDebuggerCall: Promise<unknown> = Promise.resolve();

  constructor(tab: chrome.tabs.Tab, session: ClientSession, announce: boolean) {
    this.tabId = tab.id!;
    this.session = session;
    this._announced = !announce;
    this._announce(tab);
  }

  async attach(requiredVersion: string): Promise<void> {
    await this._serialize(async () => {
      this._requiredVersion = requiredVersion;
      // The extension has the debugger already, when it took the tab back.
      if (this._attached)
        return;
      try {
        await this._detachDebuggerThatStayed();
        await chrome.debugger.attach({ tabId: this.tabId }, requiredVersion);
      } catch (error) {
        // The client does not have the tab. The next navigation announces the tab again.
        this._announced = false;
        throw error;
      }
      if (this._disposed) {
        await this._detachDebugger();
        return;
      }
      this._setAttached(true);
    });
  }

  async detach(): Promise<void> {
    await this._serialize(async () => {
      this._setAttached(false);
      await chrome.debugger.detach({ tabId: this.tabId });
    });
  }

  async sendCommand(cdpSessionId: string | undefined, method: string, params?: { [key: string]: unknown }): Promise<unknown> {
    const target = cdpSessionId ? { tabId: this.tabId, sessionId: cdpSessionId } : { tabId: this.tabId };
    try {
      return await chrome.debugger.sendCommand(target, method, params);
    } catch (error) {
      await this._reportIfRefused();
      throw error;
    }
  }

  async dispose(): Promise<void> {
    this._disposed = true;
    await this._serialize(async () => {
      await this._detachDebuggerThatStayed();
      if (!this._attached)
        return;
      this._setAttached(false);
      await this._detachDebugger();
    });
  }

  didNavigate(tab: chrome.tabs.Tab): void {
    // Chrome resets the badge of a tab on navigation.
    if (this._attached)
      showBadge(this.tabId, true);
    this._announce(tab);
  }

  didReceiveDebuggerEvent(source: chrome.debugger.DebuggerSession, method: string, params?: object): void {
    if (this._attached)
      this.session.cdpEvent(source, method, params);
  }

  didDetachDebugger(reason: string): void {
    this._debuggerStayed = false;
    this._setAttached(false);
    this.session.debuggerDetached(this.tabId, reason);
    // Chrome reports target_closed for a tab that stays open, for example when a subframe goes to an unknown scheme.
    if (reason === 'target_closed')
      void this._takeBack();
  }

  // Attaches the debugger again at once. Then the client gets the tab as a new tab.
  private async _takeBack(): Promise<void> {
    await this._serialize(async () => {
      if (this._disposed || this._attached)
        return;
      // The attach fails for a closed tab, and for a tab with a frame that extensions cannot debug.
      // The next navigation announces such a tab again.
      const attached = await chrome.debugger.attach({ tabId: this.tabId }, this._requiredVersion!).then(() => true, () => false);
      if (!attached)
        return;
      if (this._disposed) {
        await this._detachDebugger();
        return;
      }
      this._setAttached(true);
      const tab = await chrome.tabs.get(this.tabId).catch(() => undefined);
      // Chrome can detach the debugger again in the meantime.
      if (tab && this._attached && !this._disposed)
        this._announce(tab);
    });
  }

  // For a tab with a frame that extensions cannot debug, Chrome can keep the debugger attached and refuse all its commands.
  // Chrome sends no event for that, so the client gets the detach here.
  private async _reportIfRefused(): Promise<void> {
    if (!this._attached)
      return;
    const refused = await chrome.debugger.sendCommand({ tabId: this.tabId }, 'Target.getTargetInfo').then(() => false, () => true);
    if (!refused || !this._attached)
      return;
    this._setAttached(false);
    this.session.debuggerDetached(this.tabId, 'target_closed');
    // Chrome refuses the detach too, while the frame is there.
    await this._serialize(async () => {
      this._debuggerStayed = !await this._detachDebugger();
    });
  }

  // The client attaches the debugger to each tab that is announced to it.
  private _announce(tab: chrome.tabs.Tab): void {
    if (this._announced || !isDebuggableUrl(tab.url))
      return;
    this._announced = true;
    this.session.tabClaimed(tab);
  }

  private _setAttached(attached: boolean): void {
    this._attached = attached;
    // A detached tab is announced again when the client can attach to it.
    if (!attached)
      this._announced = false;
    showBadge(this.tabId, attached);
  }

  private async _detachDebugger(): Promise<boolean> {
    return await chrome.debugger.detach({ tabId: this.tabId }).then(() => true, () => false);
  }

  private async _detachDebuggerThatStayed(): Promise<void> {
    if (this._debuggerStayed)
      this._debuggerStayed = !await this._detachDebugger();
  }

  // The debugger calls of the tab run one at a time, in the order of their causes.
  private _serialize<T>(call: () => Promise<T>): Promise<T> {
    const result = this._lastDebuggerCall.then(call);
    this._lastDebuggerCall = result.catch(() => {});
    return result;
  }
}

// A new service worker has no clients, so the debuggers that the previous one left attached have no owner.
export async function detachDebuggersOfPreviousServiceWorker(): Promise<void> {
  const targets = await chrome.debugger.getTargets();
  await Promise.all(targets.map(async ({ tabId, attached }) => {
    if (tabId === undefined || !attached)
      return;
    // The detach fails for the debugger of another tool, which stays attached.
    await chrome.debugger.detach({ tabId }).then(() => showBadge(tabId, false), () => {});
  }));
}

function showBadge(tabId: number, attached: boolean): void {
  const updates = attached ? [
    chrome.action.setBadgeText({ tabId, text: '✓' }),
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#4CAF50' }),
    chrome.action.setTitle({ tabId, title: 'Connected to Playwright client' }),
  ] : [
    chrome.action.setBadgeText({ tabId, text: '' }),
    chrome.action.setTitle({ tabId, title: '' }),
  ];
  // The tab can be closed already.
  void Promise.all(updates).catch(() => {});
}
