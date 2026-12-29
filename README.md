# adviser

**Get a second opinion without leaving [Pi](https://pi.dev/) or copying the conversation into another chat.**

Pi suggests retrying a checkout request after a timeout. Before you let it write the code, you have one question: **could that place the order twice?**

Open `/advisor` and ask. The advisor uses recent chat messages for context and replies right in Pi. You can use your current model or pick a different one for reviews. The advisor can suggest a test, but it has no tools to edit your files or run commands.

![Pi’s advisor explains how a retry can create a duplicate order and suggests testing a lost response with the same idempotency key.](asserts/advisor-manual.png)

*Both examples use Pi 1.12.0’s dark theme with simulated replies and token counts.*

## Try it in Pi

You only need Pi and a model you can already use there. Tested on Windows with Pi 1.12.0 and Node.js 22.24.0.

> **Before you start:** Advisor calls can cost money and include recent chat text by default. After three tool failures, adviser can also ask automatically. To turn off automatic reviews, create `~/.pi/agent/advisor.json` with `{ "auto": false }` or update the `auto` field in your existing file before starting Pi. You and Pi can still ask directly.

Try it for one session:

```sh
pi -e git:github.com/EarthanLuo/adviser
```

Or install it for future sessions:

```sh
pi install git:github.com/EarthanLuo/adviser
```

If Pi is already open, run `/reload`. Then try the example above:

1. Type `/advisor` in Pi and select **Ask → Default**.
2. Enter **Can we safely retry checkout after a timeout?**
3. Read the reply in your conversation. Pi waits for your next instruction, so you can decide whether to act on it.

Just looking around? Opening the menu makes no model call. Press **Esc** to go back one level or exit.

## Let Pi ask while it works

The first test covers a lost response. Is that enough? In the same conversation, give Pi this prompt:

> Use `ask_advisor` to find one case our retry test still misses.

![Pi calls ask_advisor, gets a suggestion to send two requests concurrently, and plans a second test.](asserts/advisor-tool.png)

The advisor spots a different risk: two requests could arrive *at the same time*. With `ask_advisor`, Pi gets the reply directly and can act on it without waiting for you to relay the advice.

Two more prompts to try:

- **Debug a flaky test:** “Before increasing the timeout again, use `ask_advisor` to suggest one experiment that would distinguish a slow server from a race.”
- **Review a migration:** “Ask the advisor what could break if the old and new app versions share this database for an hour. Show me how we'd check.”

## Choose who reviews your work

By default, adviser makes a separate call to your current Pi model. No second account is required.

- **For one question:** `/advisor` → **Ask → Choose provider for this call**.
- **For future reviews:** `/advisor` → **Settings → Model**. Choose a model from Pi's list without changing your coding model. **Thinking** sets the advisor's reasoning level separately.
- **To see what ran:** `/advisor` → **Call history** shows the model, outcome, duration and available usage for calls on this branch. Looking at history never repeats a call. Press **Ctrl+O** in the conversation to expand a tool result or receipt.

## Get help when Pi gets stuck

By default, adviser steps in after **three failed tool results** across consecutive failing turns. A clean turn resets the count. The default limit is **one automatic review per user request**. If the advisor answers `OK`, you'll see `ok-suppressed` in history instead of another message in the chat.

Prefer a review of the final answer instead? Set these fields in `~/.pi/agent/advisor.json`:

```json
{
  "auto": {
    "toolErrorThreshold": 0,
    "reviewFinalAnswer": true
  }
}
```

If the reviewer spots a problem, Pi gets another turn to address it. To disable all automatic reviews, use `{ "auto": false }` instead. Keep any other settings already in the file.

## What gets shared?

The selected provider receives the question, any extra context and, by default, up to 60,000 characters of recent conversation. The excerpt includes tool names and success or failure, **not** raw tool arguments, output, attachments, summaries or hidden reasoning. Chat text can still contain secrets. Keep sensitive details out of questions and context.

For a self-contained question, ask Pi to use `ask_advisor` with `includeConversation: false`. This skips the excerpt for that call. Pi still stores submitted tool calls and replies according to your session settings. Provider retention policies also apply.

<details>
<summary>Settings, limits and troubleshooting</summary>

Settings are shared across projects in Pi's agent directory (`~/.pi/agent/` unless changed with `--agent-dir` or `PI_CODING_AGENT_DIR`). Menu selections save immediately. If another window changed the same setting, reopen the picker. Invalid configuration blocks calls and saves until you fix the file.

These are the defaults for `advisor.json`:

```json
{
  "provider": "",
  "model": "",
  "thinking": "",
  "maxTranscriptChars": 60000,
  "systemPromptAppend": "",
  "auto": {
    "enabled": true,
    "reviewFinalAnswer": false,
    "toolErrorThreshold": 3,
    "everyNTurns": 0,
    "maxCallsPerRun": 1
  }
}
```

- **Model:** Use `provider/model-id` or a bare ID with `provider`. For IDs containing `/`, use the full form. A one-off provider choice can also come from the tool. Pi virtual models can route to another provider; choose a physical model if the destination matters.
- **Thinking:** Leave empty to inherit, or choose `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`, subject to model support.
- **Automatic reviews:** `toolErrorThreshold` (0–50) and `everyNTurns` (0–1,000) control error and periodic reviews. Zero disables that trigger. `maxCallsPerRun` (0–20) counts automatic attempts, including failures and silent `OK` replies. It doesn't cap manual questions or tool calls.
- **Size and time:** The excerpt limit is 2,000–500,000 characters. Questions and replies allow 12,000 characters each; extra context and appended instructions allow 20,000 each. Only one call runs at a time. After 90 seconds adviser stops waiting and doesn't retry. A provider may still finish or charge for the request.
- **Missing menu items?** Use the main interactive Pi terminal. Visible RPC clients can ask but don't have Settings or Call history. Print, JSON and child sessions can't run advice.
- **Upgrading from 0.1.x?** `/advisor` replaces `/advisor-config`, `/advisor-log` and argument shortcuts. See the [changelog](CHANGELOG.md).

</details>

## Contributing

Have an idea or found a bug? [Open an issue](https://github.com/EarthanLuo/adviser/issues). To run adviser locally, test a change or send a pull request, start with the [developer guide](DEVELOPMENT.md).
