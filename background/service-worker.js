// Manifest V3 Service Worker for Direct PDF Editor
// Follows all MV3 best practices: no global state, async/await with try/catch, user feedback on context menu actions.

const MENU_ID_OPEN_PDF = 'open-in-direct-pdf-editor';

chrome.runtime.onInstalled.addListener(async () => {
  try {
    await chrome.contextMenus.removeAll();
    chrome.contextMenus.create({
      id: MENU_ID_OPEN_PDF,
      title: 'Direct PDF Editor で直接編集する',
      contexts: ['page', 'link']
    });
  } catch (err) {
    console.error('Failed to initialize context menus:', err);
  }
});

function isLikelyPdfUrl(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'chrome-extension:' || parsed.protocol === 'chrome:') {
      return false;
    }
    return parsed.pathname.toLowerCase().endsWith('.pdf');
  } catch {
    return false;
  }
}

async function openEditorTab(pdfUrl) {
  try {
    const baseUrl = chrome.runtime.getURL('editor/editor.html');
    const targetUrl = pdfUrl
      ? `${baseUrl}?url=${encodeURIComponent(pdfUrl)}`
      : baseUrl;
    await chrome.tabs.create({ url: targetUrl });
  } catch (err) {
    console.error('Failed to open editor tab:', err);
  }
}

chrome.action.onClicked.addListener(async (tab) => {
  try {
    const candidateUrl = tab?.url && isLikelyPdfUrl(tab.url) ? tab.url : null;
    await openEditorTab(candidateUrl);
  } catch (err) {
    console.error('Error handling action click:', err);
  }
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== MENU_ID_OPEN_PDF) return;
  try {
    const candidateUrl = info.linkUrl || info.pageUrl || tab?.url || null;
    const pdfUrl = isLikelyPdfUrl(candidateUrl) ? candidateUrl : null;
    await openEditorTab(pdfUrl);

    // Show user confirmation via badge feedback
    await chrome.action.setBadgeBackgroundColor({ color: '#10B981' });
    await chrome.action.setBadgeText({ text: 'OPEN' });
    await chrome.storage.local.set({ lastOpenedAt: Date.now() });
  } catch (err) {
    console.error('Error handling context menu click:', err);
  }
});
