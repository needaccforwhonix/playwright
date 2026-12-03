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

import fs from 'fs/promises';
import path from 'path';

import { test, expect } from './harness';

import type { RelayPeer, User } from './harness';

type Detach = { source: { tabId?: number, frameId?: string }, reason: string };

// Records the debugger detach events that Chrome sends to the extension.
async function recordDebuggerDetach(user: User): Promise<() => Promise<Detach[]>> {
  await user.chrome(async chrome => {
    const detaches: object[] = (globalThis as any).__detaches = [];
    chrome.debugger.onDetach.addListener((source: object, reason: string) => detaches.push({ source, reason }));
  });
  return () => user.chrome(async () => (globalThis as any).__detaches);
}

// Chrome detaches the debugger from the tab when one of its frames goes to a scheme that Chrome does not know.
async function addFrameWithUnknownScheme(user: User, title: string): Promise<void> {
  await user.pageOf(title).evaluate(() => {
    const iframe = document.createElement('iframe');
    iframe.src = 'customscheme://cc/';
    document.body.appendChild(iframe);
  }).catch(() => {});
}

// The announcements and the detaches of the tab that the client got, in their order.
function announcementsAndDetaches(client: RelayPeer, tabId: number): string[] {
  const isForTab = (event: RelayPeer['events'][0]) => event.method === 'chrome.tabs.onCreated' ? event.params[0].id === tabId : event.params[0]?.tabId === tabId;
  return client.events.filter(event => event.method !== 'chrome.debugger.onEvent' && isForTab(event)).map(event => event.method);
}

// An extension that adds its own frame to the page "Framed". Chrome does not let other extensions debug such a frame.
const testWithFrameInjector = test.extend({
  extraExtensions: async ({}, use, testInfo) => {
    const injector = testInfo.outputPath('frame-injector');
    await fs.mkdir(injector);
    await fs.writeFile(path.join(injector, 'manifest.json'), JSON.stringify({
      manifest_version: 3,
      name: 'Frame injector',
      version: '1.0',
      content_scripts: [{ matches: ['http://*/*'], js: ['content.js'], run_at: 'document_idle' }],
      web_accessible_resources: [{ resources: ['frame.html'], matches: ['<all_urls>'] }],
    }));
    await fs.writeFile(path.join(injector, 'content.js'), `
      if (location.pathname === '/Framed') {
        const frame = document.createElement('iframe');
        frame.src = chrome.runtime.getURL('frame.html');
        document.documentElement.appendChild(frame);
      }
    `);
    await fs.writeFile(path.join(injector, 'frame.html'), '<!DOCTYPE html><title>Foreign frame</title>');
    await use([injector]);
  },
});

test('frame with an unknown scheme detaches the debugger from the tab, and the tab stays open', {
  annotation: { type: 'issue', description: 'https://github.com/microsoft/playwright/issues/42089' },
}, async ({ user, connectWithToken }) => {
  const client = await connectWithToken('worker');
  await client.navigate('SignIn');
  const detaches = await recordDebuggerDetach(user);

  await addFrameWithUnknownScheme(user, 'SignIn');

  // The detach is for the tab, not for the frame.
  await expect.poll(detaches).toEqual([{ source: { tabId: await user.tabId('SignIn') }, reason: 'target_closed' }]);
  expect(await user.tabs()).toContain('SignIn');
});

test('client controls the tab again after a frame with an unknown scheme detaches the debugger', {
  annotation: { type: 'issue', description: 'https://github.com/microsoft/playwright/issues/42089' },
}, async ({ user, connectWithToken }) => {
  const client = await connectWithToken('worker');
  await client.navigate('SignIn');
  const detaches = await recordDebuggerDetach(user);

  await addFrameWithUnknownScheme(user, 'SignIn');
  await expect.poll(detaches).toHaveLength(1);

  await client.expectControls('SignIn');
  expect(await client.mcp.callTool({ name: 'browser_take_screenshot', arguments: {} })).toHaveResponse({
    code: expect.stringContaining('page.screenshot'),
  });
});

test('client controls the tab again after each detach of the debugger', async ({ user, connectWithToken }) => {
  const client = await connectWithToken('worker');
  await client.navigate('SignIn');
  const detaches = await recordDebuggerDetach(user);

  for (const count of [1, 2, 3]) {
    await addFrameWithUnknownScheme(user, 'SignIn');
    await expect.poll(detaches).toHaveLength(count);
    await client.expectControls('SignIn');
  }
});

test('extension takes the tab back at once and reports it to the client as a new tab', async ({ user, connectRelay }) => {
  const client = await connectRelay('worker');
  const { result: tab } = await client.send('chrome.tabs.create', { url: user.urlOf('SignIn') });
  expect(await client.attach(tab.id)).toEqual({ result: {} });
  await expect.poll(() => user.tabs()).toContain('SignIn');

  await addFrameWithUnknownScheme(user, 'SignIn');

  // The detach comes first, then the tab as a new tab.
  await expect.poll(() => announcementsAndDetaches(client, tab.id)).toEqual(['chrome.debugger.onDetach', 'chrome.tabs.onCreated']);
  // The extension has the debugger again, so the commands work, and the attach of the client changes nothing.
  expect(await client.sendToTab(tab.id, 'Runtime.evaluate', { expression: 'document.title', returnByValue: true })).toEqual({
    result: { result: expect.objectContaining({ value: 'SignIn' }) },
  });
  expect(await client.attach(tab.id)).toEqual({ result: {} });
  expect(await user.tab('SignIn')).toEqual({ group: 'Playwright · worker', badge: '✓' });
});

testWithFrameInjector('tab that Chrome refuses to debug is closed for the client, and comes back on its next page', async ({ user, connectRelay }) => {
  const client = await connectRelay('worker');
  const { result: tab } = await client.send('chrome.tabs.create', { url: user.urlOf('Alpha') });
  expect(await client.attach(tab.id)).toEqual({ result: {} });
  await expect.poll(() => user.tabs()).toContain('Alpha');
  const title = { expression: 'document.title', returnByValue: true };

  await user.navigateTab('Alpha', 'Framed');

  // With the frame of another extension in the page, Chrome refuses the commands.
  // Chrome can keep the debugger attached and send no detach, so the extension sends the detach.
  await expect.poll(() => client.sendToTab(tab.id, 'Runtime.evaluate', title)).toEqual({ error: expect.any(String) });
  expect(announcementsAndDetaches(client, tab.id).at(-1)).toBe('chrome.debugger.onDetach');

  await user.navigateTab('Framed', 'Beta');
  await expect.poll(() => announcementsAndDetaches(client, tab.id).at(-1)).toBe('chrome.tabs.onCreated');
  expect(await client.attach(tab.id)).toEqual({ result: {} });
  expect(await client.sendToTab(tab.id, 'Runtime.evaluate', title)).toEqual({ result: { result: expect.objectContaining({ value: 'Beta' }) } });
});

testWithFrameInjector('tab that the client could not attach comes to the client on its next page', async ({ user, connect }) => {
  await user.openTab('Framed');
  // The frame of another extension is in the page, so the attach of the client fails.
  const client = await connect('worker', { tabs: ['Framed'] });
  expect(await client.tabs()).not.toContain('Framed');

  await user.navigateTab('Framed', 'Beta');
  await client.expectControls('Beta');
  expect(await user.tab('Beta')).toEqual({ group: 'Playwright · worker', badge: '✓' });
});

testWithFrameInjector('client reports an error when the frame of another extension detaches the debugger', {
  annotation: { type: 'issue', description: 'https://github.com/microsoft/playwright/issues/43230' },
}, async ({ user, connectWithToken }) => {
  const client = await connectWithToken('worker');
  const detaches = await recordDebuggerDetach(user);

  const response = await client.mcp.callTool({ name: 'browser_navigate', arguments: { url: user.urlOf('Framed') } });
  expect(response).toHaveResponse({
    isError: true,
    error: expect.stringContaining('frame that extensions are not allowed to debug'),
  });
  expect(JSON.stringify(response)).not.toContain('TypeError');
  await expect.poll(detaches).toContainEqual(expect.objectContaining({ reason: 'target_closed' }));

  // The client works after the error. The tab can come back for a moment, until the frame is there and Chrome refuses its commands.
  await expect(async () => {
    await client.navigate('Alpha');
    expect(await client.snapshot()).toContain('Page Alpha');
  }).toPass();
});
