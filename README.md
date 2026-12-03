# ApplyPilot

A Chrome extension that fills in job applications with your own answers and uploads your résumé. You check the form and click Submit. It never does.

![ApplyPilot filling a test application. Twelve fields are filled, and the arbitration agreement is left for the person.](docs/screenshot.png)

<sub>A test form with a made-up person. The written answer in this picture comes from the test suite, not a live Claude call.</sub>

I built this for my own job search, with Claude Code. Most tools like this try to apply to as many jobs as possible. I wanted one that handles the typing, uses only true things about me, and leaves the decisions to me.

## What it does

- **Fills the boring parts:** contact details, school, work authorization, dropdowns and the résumé upload, usually in a few seconds.
- **Drafts the written answers** with Claude, if you add an API key. Claude is told to use only what's in your files, and the panel shows which answers it wrote.
- **Tells you what's left.** Anything it can't answer goes to a "Needs you" list that takes you to the right box.
- **Remembers your corrections** for the next form at the same company.
- **Keeps a list** of what you applied to, in a spreadsheet file on your computer.

## What it won't do

- Click Submit, type passwords, enter verification codes or get around CAPTCHAs.
- Sign legal agreements, unless you turn that on.
- Guess an answer you left blank.

## How it works

The extension reads the form and sends its questions to a small server on your own computer (`127.0.0.1` only). The server works through them in this order:

1. **Fixed rules** match common questions to `answers.json`. Work authorization, sponsorship and demographic questions are answered here first, so a wrong guess can't override you.
2. **Your own past answers** at that company.
3. **Claude** gets the rest, with your résumé text as its only source. Short questions go to a fast model and essays go to a stronger one. If Claude picks an option that isn't on the form, the answer is thrown out and the question goes to you.

Then the extension fills the form and reads the fields back to check that the answers stuck.

Job pages are treated as untrusted. Page text reaches Claude marked as data, not instructions. The server only answers this extension, using a private key made on your computer, so websites and other extensions can't talk to it. The panel is built so the page can't read it or click it.

## Setup

About 20 minutes, mostly typing in your details. You need Google Chrome and [Node.js](https://nodejs.org) 22 or newer.

**1. Download it.** Put it somewhere permanent, like your home folder.

```bash
git clone https://github.com/Jiming-C/applypilot.git
cd applypilot
npm install
npm run setup
```

No git? Use **Code → Download ZIP** on this page, unzip it, and run the last two commands in that folder.

**2. Fill in your details.** `npm run setup` made these files for you. Git ignores them, so they stay out of any commit.

| File | What goes in it |
|---|---|
| `answers.json` | Your name, contact details, school and standard answers. Leave anything blank that you'd rather answer yourself. See `answers.example.json` for a filled-in one. |
| `profile/` | Your résumé PDF, named the way employers should see it. Put its name in `answers.json` under `files`, like `"resume": "profile/Alex Example Resume.pdf"`. |
| `profile/cv.md` | The full text of your résumé. |
| `profile/experiences.md` | Optional. More detail about your work, for better written answers. |
| `api-key.txt` | Optional. A [Claude API key](https://platform.claude.com), for written answers and unusual questions. Anthropic charges you for what you use, so set a spending limit. Without a key, the standard fields still fill. |

On a Mac, don't edit `answers.json` in TextEdit. It can swap in curly quotes, which break the file.

**3. Check it and start it.**

```bash
npm run check
npm start
```

`check` lists anything missing or mistyped. Leave the `start` window open while you apply. On a Mac, `zsh install-mac.sh` starts it at every login instead, and `zsh install-mac.sh remove` undoes that.

**4. Add the extension to Chrome.** Go to `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose the `extension` folder. Then pin ApplyPilot from the puzzle-piece menu.

## Using it

1. Open an application form and click the ApplyPilot icon, or press **Alt+Shift+F** (Option+Shift+F on a Mac).
2. Stay on that tab while it fills. Chrome shows a bar saying ApplyPilot "started debugging this browser". That's how it makes real clicks on stubborn dropdowns, and the bar goes away by itself.
3. Read every answer, especially the written ones. Fix what needs you.
4. Click the site's Submit button yourself. The application is then added to `data/applications.csv`.

On forms with several pages, click ApplyPilot again on each one.

### Answers that need certain wording

These get matched to whatever options a form offers, so write them this way in `answers.json`:

| Answer | Write it like this |
|---|---|
| Yes or no answers | `Yes` or `No` |
| `authorized` | Can you legally work in the US now? |
| `sponsorship` | Will you need a visa sponsored, now or later? |
| Dates | `May 2027` for graduation and start dates |
| `state`, `stateFull` | `TX` and `Texas` |
| `veteran` | `I am not a protected veteran` or `I am a protected veteran` |
| `disability` | `No, I do not have a disability` or `Yes, I have a disability` |
| Anything you'd rather not say | `I don't wish to answer` (the default for gender, race and so on) |

## Where your information goes

- **Your computer:** your files, plus `data/`, which holds your application list, remembered answers and recent fill reports.
- **The employer's site:** what ApplyPilot fills in and uploads. Some sites save a draft before you submit.
- **Anthropic, only if you add an API key:** the form's questions, the page's text, `answers.json` (without the file paths), `cv.md` and `experiences.md`.

There's no account, no analytics and no server of mine. Chrome will warn that the extension can read and change data on all websites, because job forms live on thousands of different sites. It only fills a page when you start it.

## Limits

- **It's for US applications.** The rules know US states, US work authorization and US demographic questions.
- **Sites vary.** I've used it most on Greenhouse and Ashby. Workday, Oracle and Eightfold forms work too, with more left for you to do.
- **Only use it on applications you trust.** A bad page could hide extra boxes to collect your answers. ApplyPilot skips the hidden boxes it can spot, but it won't catch every trick.
- **Claude can be wrong.** You're the one submitting, so read it first. With a key, it also answers Yes to routine questions like "Will you take a background check?" unless your files say otherwise.
- **Privacy-notice boxes get ticked for you.** Set `autoAcknowledgePrivacyNotices` to `false` to turn that rule off. Claude may still tick a required one.
- **I've only run it on a Mac.** Windows and Linux should work with `npm start`, but I haven't tried them.

## If something's wrong

| What you see | What to do |
|---|---|
| "ApplyPilot isn't running" | Run `npm start` and keep the window open. |
| "port 4777 is already in use" | It's already running in another window. |
| "answers.json has a typo" | Usually a missing comma, or a missing or curly quote, near the place it names. |
| "wrong key" | Chrome loaded the extension from a different folder than the one the server runs in. Remove it and load the `extension` folder again. |
| Nothing happens when you click | Refresh the job page. If that doesn't help, reload ApplyPilot at `chrome://extensions`. |
| A dropdown didn't fill | Keep the tab in front and click **Fill again**, or pick it yourself. |

## Tests

```bash
npm test
```

This checks the rules with a made-up person and a fake Claude. `npm run test:browser` loads the real extension in Chromium and fills a test form from start to finish. It needs Playwright: `npm install --no-save playwright && npx playwright install chromium`.

`agent-trigger.mjs` lets an AI agent on your computer start a fill with a signed, one-time message. The result is saved in `data/last-report.json`. You can ignore it.

## License

[MIT](LICENSE). Other projects are also called ApplyPilot. This one isn't connected to them, or to Anthropic.
