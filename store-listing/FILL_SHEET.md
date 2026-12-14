# Chrome Web Store fill sheet: OBTO agent (egjaomfcjndkpcapekhnccbhaiiipcbi)

Images are in `~/Downloads/obto-agent-store/`. Click **Save draft** after each tab. Do not click Submit.

## 1. Store listing tab

**Description**
```
OBTO agent lets your OBTO AI agent open, read and, when you allow it, act on web pages in its own tab group in your Chrome, signed in as you, only on sites you approve.

How it works
1. Install the OBTO bridge on your computer: npm install -g @obtoai/agent-bridge, then run obto-bridge browser extension install.
2. Add this extension and click "I agree, turn it on". Nothing connects before you agree.
3. Ask your agent in OBTO to do something on a site, for example "read my Hacker News profile".
4. OBTO asks you to approve that site. The agent then works in its own "OBTO agent" tab group.

You stay in control
- Every site needs your approval in OBTO, for one task or for longer.
- The agent works only in its own tab group. Your other tabs are not visible to it.
- It never types passwords, payment details or one-time codes.
- It never sends, posts, submits, buys, pays or deletes for you. It prepares the step; you press the button.
- Press Stop in the extension or in OBTO to end its use of your browser at once.

Privacy
Page text the agent reads goes only to your OBTO conversation and the AI model you chose. It is never sold, never used for ads and never used to train AI models. Details: https://www.obto.co/privacy#chrome-extension

Requirements
An OBTO account and the OBTO bridge on this computer (macOS or Linux).

Source code: https://github.com/obto-inc/agent-bridge
```

**Category:** Productivity → Workflow & planning
**Language:** English

**Store icon:** `store-icon-128.png` (done)

**Screenshots** (in this order):
1. `screenshot-1-reads-your-pages.png`
2. `screenshot-2-approve-each-site.png`
3. `screenshot-3-consent-first.png`
4. `screenshot-4-stop-any-time.png`
5. `screenshot-5-you-press-send.png`

**Small promo tile:** `promo-small-440x280.png`
**Marquee promo tile:** `promo-marquee-1400x560.png`

**Official URL:** leave as None (needs Search Console verification first)

**Homepage URL**
```
https://www.obto.co
```
**Support URL**
```
https://github.com/obto-inc/agent-bridge/issues
```
**Mature content:** No

## 2. Privacy tab

**Single purpose description**
```
Lets the user's OBTO AI agent open, read and, when the user allows it, act on web pages in its own tab group in the user's Chrome, signed in as the user, only on sites the user approves.
```

**tabs justification**
```
Open and list the agent's own tabs and read their address and title.
```
**tabGroups justification**
```
Keep the agent's tabs in one labelled "OBTO agent" group so the user sees them and they stay separate from the user's tabs.
```
**scripting justification**
```
Read page text and click or type in the agent's own tabs, using functions packaged in the extension.
```
**nativeMessaging justification**
```
Talk to the OBTO bridge program the user installed on this computer, which carries the agent's requests from OBTO.
```
**storage justification**
```
Remember the user's consent, the On/Off switch and the agent's tab list.
```
**idle justification**
```
Check whether the user is currently idle before briefly focusing an agent tab, so the extension does not steal focus while the user is actively working in another Chrome window.
```
**debugger justification**
```
Used strictly on tabs inside the user-approved "OBTO agent" tab group for two actions: capturing screenshots of a covered agent window (Page.captureScreenshot) and sending real mouse clicks (Input.dispatchMouseEvent) when controls require user activation. The debugger attaches only for that action and automatically detaches after 20 seconds of inactivity.
```
**Host permission justification**
```
The agent works on whatever site the user approves for a task. Each site still needs the user's approval in OBTO, and the extension refuses sites without it.
```

**Are you using remote code?** No, I am not using remote code.

**Data usage: tick**
- Personally identifiable information
- Personal communications
- Web history
- User activity
- Website content

**Data usage: leave unticked**
- Health information
- Financial and payment information
- Authentication information
- Location

**Certifications:** tick all three.

**Privacy policy URL**
```
https://www.obto.co/privacy#chrome-extension
```

## 3. Distribution tab

- **Payments:** Free of charge
- **Visibility:** Private (trusted testers)
- **Regions:** All regions

## 4. Test instructions tab

Leave empty for now. It needs the reviewer's OBTO account first.
