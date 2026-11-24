// Optional providers driven purely through the DOM: the conversation is typed as one
// transcript and the reply is read from the last assistant bubble until it stops changing.
//
// These selectors were written from the public UIs and are NOT verified against your
// accounts. Override any of them per account in accounts.json:
//   { "id": "gpt", "provider": "chatgpt", "selectors": { "reply": "...", "busy": "..." } }

// signedIn: true / false (confirmed signed out) / null (can't tell yet, page still loading).
const signedInBy = (signedInSelector, signedOutSelector) => `(() => {
  if (document.querySelector(${JSON.stringify(signedOutSelector)})) return { signedIn: false, detail: 'sign-in button visible' };
  if (document.querySelector(${JSON.stringify(signedInSelector)})) return { signedIn: true, detail: location.host };
  return { signedIn: null, detail: 'signed-in UI not rendered yet' };
})()`;

export const chatgpt = {
  id: 'chatgpt',
  home: 'https://chatgpt.com/',
  hosts: ['chatgpt.com'],
  defaultMode: 'default',
  modes: {
    default: {
      url: 'https://chatgpt.com/?temporary-chat=true',
      input: '#prompt-textarea',
      submit: 'button[data-testid="send-button"]',
      reply: '[data-message-author-role="assistant"]',
      busy: 'button[data-testid="stop-button"]',
      strategy: 'transcript',
    },
  },
  signedInProbe: signedInBy('[data-testid="accounts-profile-button"], [data-testid="profile-button"], nav', 'button[data-testid="login-button"]'),
};

export const gemini = {
  id: 'gemini',
  home: 'https://gemini.google.com/app',
  hosts: ['gemini.google.com'],
  defaultMode: 'default',
  modes: {
    default: {
      url: 'https://gemini.google.com/app',
      input: 'rich-textarea .ql-editor, div.ql-editor[contenteditable="true"]',
      submit: 'button.send-button, button[aria-label*="Send" i]',
      reply: 'model-response message-content, model-response .markdown',
      busy: 'button[aria-label*="Stop" i]',
      strategy: 'transcript',
    },
  },
  signedInProbe: signedInBy('rich-textarea', 'a[href*="ServiceLogin"], a[href*="accounts.google.com/signin"]'),
};

export const grok = {
  id: 'grok',
  home: 'https://grok.com/',
  hosts: ['grok.com'],
  defaultMode: 'default',
  modes: {
    default: {
      url: 'https://grok.com/',
      input: 'textarea, div[contenteditable="true"]',
      submit: 'button[type="submit"]',
      reply: '.items-start .message-bubble, [data-testid="assistant-message"]',
      busy: 'button[aria-label*="Stop" i]',
      strategy: 'transcript',
    },
  },
  signedInProbe: signedInBy('textarea, div[contenteditable="true"]', 'a[href*="sign-in"], a[href*="/login"]'),
};
