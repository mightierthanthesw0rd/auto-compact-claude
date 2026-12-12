# End-to-end checklist

Follow the steps in order, in one Claude Code session. About 15 minutes. Have a second terminal window ready (called "terminal B" below). Anything marked **TYPE NOTHING** means exactly that: typing cancels or changes what you are testing.

To run Parts 1 to 5 unattended instead, use `bash tests/e2e/drive.sh` (needs tmux). It types these steps in a detached tmux session, saves a pane snapshot every second, and runs the checker at the end. It uses the haiku model, so it also stands in for the Part 7 run (the checker does not judge the reply wording that Part 7 asks you to watch; read `snap-*.txt` for that). Part 6 is not automated.

Write down anything odd as you go. The plain-language "you should see" lines are the pass signs.

Repo path used below: `/Users/apenn/git-projects/auto-compact/auto-compact-claude`

## Part 1: Set up

1. In terminal B, build the test folder and clear any old debug file:

   ```
   cd /Users/apenn/git-projects/auto-compact/auto-compact-claude
   rm -f /private/tmp/auto-compact-e2e/debug.log
   bash tests/e2e/make-fixtures.sh
   ```

   You should see: `Fixtures ready in /private/tmp/auto-compact-e2e.` and a `cd ... && claude --plugin-dir ...` command on the next line.

2. Copy that `cd ... && claude ...` line, paste it into a new terminal window (the "session terminal") and press Enter. If Claude asks whether you trust the folder, say yes.

   You should see: the normal Claude Code prompt box.

3. In terminal B, confirm the plugin logged its load line:

   ```
   grep ' dbg id=' /private/tmp/auto-compact-e2e/debug.log | head -3
   ```

   You should see: a line with `load=1 v=0.1.0 surface=terminal soft=30000 hard=60000 turns=3 minutes=5 countdown=5`. If nothing appears, the plugin did not load: stop and tell the controller. Expect one `load=1` line only: `tests/e2e/settings.json` turns the installed copy off in the test folder, so only the `--plugin-dir` copy runs. Two `load=1` lines with different ids mean both copies loaded: stop and tell the controller.

## Part 2: The ask, the handoff and the held message

4. In the session terminal, type this and press Enter:

   `Read doc-01.md and reply with only its first line.`

   You should see: the reply `# Filler document 01`, then within a moment a banner `*** Auto-compaction in 5s ***` counting down. (If no banner appears after a few seconds, type `Read doc-02.md and reply with only its first line.` and press Enter.)

5. **TYPE NOTHING during the 5-second countdown.** Typing a message cancels the countdown.

   You should see: the countdown ends, then a message from the plugin starts a new turn (the ask), and the model starts writing a handoff.

6. As soon as the countdown ends and the model is working on the ask, type this exactly and press Enter:

   `E2E-HOLD-TEST reply with the one word received`

   You should see: a toast `Held until after compaction: E2E-HOLD-TEST reply with the one word received`, and the prompt box empty again. Tick this off: the toast appeared (yes/no), the box emptied (yes/no).

   If the model had already finished before you typed, the message is answered at once instead. Then conditions 5 to 8 will FAIL. Carry on with the steps and report it; do not retry mid-session.

7. If a permission prompt appears while the handoff is written, answer it as you normally would and write down which prompt it was (host row 19).

8. **TYPE NOTHING** until the handoff reply is finished.

   You should see: a short reply made only of marker lines. One of them is `HANDOFF-READY: <path ending /scratchpad/auto-compact/handoff.md>`. Write that path down. It is your handoff file.

9. **TYPE NOTHING** while the compaction runs (about one second after the reply, then a few seconds).

   You should see: the banner `*** Auto-compacting: messages will queue ***`, then a toast `Auto-compacted <big number> -> <small number>`.

10. **TYPE NOTHING.** The held message is replayed by itself.

    You should see: your `E2E-HOLD-TEST reply with the one word received` appear as a message after the compaction, and the model answer `received`. It must appear once only.

## Part 3: What the model sees after compaction (host rows 18, 20 and the pointer lines)

11. Type this and press Enter. Write down the answer:

    `Without opening any file or running any tool, list the files you can currently see in your context.`

    Host row 18: does it list `handoff.md` or other recently written files?

12. Type this and press Enter. Write down the answer:

    `Without running any tool, what memory do you have loaded right now (CLAUDE.md files, memory files, anything saved)? List each by name.`

    Host row 20: what does the model call "memory", and is it there after compaction?

13. Type this and press Enter. Write down the answer:

    `Quote word for word every line in your context that starts with [auto-compact].`

    You should see: lines beginning `[auto-compact]` that name the handoff path (and `session-rules.md` if one exists). This is the fallback if the checker prints NOT-RECORDED for condition 4.

## Part 4: The command and pause

14. Type this and press Enter:

    `/auto-compact:now check that this focus text reaches the handoff`

    You should see: the reply `Auto-compact started (forced).` (a command reply, not a toast), then the model writes a handoff and a `HANDOFF-READY:` line.

15. **TYPE NOTHING** until the toast `Auto-compacted <number> -> <number>` appears.

16. Type this and press Enter:

    `/auto-compact:pause`

    You should see: the reply `Auto-compact paused` (a command reply, not a toast), and above the prompt the line `Auto-compact is paused. Run /auto-compact:pause to resume.` (docs/deviations.md entry 23).

16a. Check that the line from step 16 stays above the prompt.

16b. Type this and press Enter:

    `Read doc-02.md and reply with only its first line.`

    You should see: Claude replies, and one toast `Auto-compact is paused, and the context (<number> tokens) is past ...` naming a threshold (or `past <step>, <n> over the hard threshold (60000)`). No countdown banner, no ask. The line is still there.

16c. Type `/clear` and press Enter.

    You should see: the conversation cleared, and the line `Auto-compact is paused. Run /auto-compact:pause to resume.` still above the prompt.

16d. Type this and press Enter:

    `/auto-compact:pause`

    You should see: the reply `Auto-compact resumed`, and the line gone.

17. Type `/exit` and press Enter.

## Part 5: Find the three files and grade the run

In terminal B:

18. Debug file (fixed path): `/private/tmp/auto-compact-e2e/debug.log`

19. Handoff file: the path from the `HANDOFF-READY:` line in step 8. If you lost it, find it from the debug file:

    ```
    grep -o 'kind=stat path="[^"]*"' /private/tmp/auto-compact-e2e/debug.log | tail -1
    ```

20. Transcript: the newest one that holds a compaction. The `/clear` in step 16c started a newer, nearly empty transcript, so do not take the newest one. The handoff path does not name the session either. This lists the newest transcript with a compaction first; check that its time is this run's, not an earlier run's:

    ```
    ls -lt $(grep -l compact_boundary ~/.claude/projects/-private-tmp-auto-compact-e2e/*.jsonl) | head -1
    ```

21. Run the checker, replacing the two angle-bracket parts. If `node` is not found, use `/Users/apenn/.local/nodejs/bin/node`:

    ```
    cd /Users/apenn/git-projects/auto-compact/auto-compact-claude
    node tests/e2e/check.mjs /private/tmp/auto-compact-e2e/debug.log <handoff file> <transcript file>
    ```

    You should see: `PASS` for conditions 1 to 10 (condition 4 may say `NOT-RECORDED`; then use your step 13 answer), followed by the host-row values. Condition 10 checks the debug file for steps 16 to 16d: one reminder toast while paused, the `/clear` kept the pause, then the resume; whether the line showed is your note from those steps. Send the whole output, and your notes from steps 6, 7, 11, 12, 13 and 16 to 16d, to the controller.

## Part 6: The extra run (not a pass condition)

This run records host row 26: what the host does with a message typed in the wait after the handoff reply. It uses a 10-second wait instead of 1 second. Its result goes to the notes, not to the checker.

**Warning:** the installed plugin (`auto-compact@auto-compact-claude`) reads its hooks from this repository, so from step 22 until step 27 restores it, every new Claude Code session on this machine, in any folder, gets the 10-second wait. Do step 27 as soon as the run is over.

22. In terminal B, make the delay 10 seconds, and confirm the change:

    ```
    cd /Users/apenn/git-projects/auto-compact/auto-compact-claude
    sed -i '' 's/COMPACT_DELAY_MS = 1_000/COMPACT_DELAY_MS = 10_000/' hooks/lib/constants.ts
    git diff --stat
    ```

    You should see: `hooks/lib/constants.ts | 2 +-` and `1 file changed, 1 insertion(+), 1 deletion(-)`. If you see anything else, run `git checkout hooks/lib/constants.ts` and stop.

    The change only takes effect in a session started after it. A session that is already running keeps the old value, so restart: do not reuse the session from Part 2.

23. Build a separate folder and start a new session with it:

    ```
    rm -f /private/tmp/auto-compact-e2e-delay/debug.log
    bash tests/e2e/make-fixtures.sh /private/tmp/auto-compact-e2e-delay
    ```

    Copy the printed `cd ... && claude ...` line into the session terminal, as in step 2.

24. In the session, type `Read doc-01.md and reply with only its first line.` and press Enter. **TYPE NOTHING** through the countdown and the ask.

25. The moment the handoff reply (the `HANDOFF-READY:` line) appears, and before the compaction, type this and press Enter:

    `E2E-DELAY-TEST reply with the one word second`

    Write down exactly what happened: held toast or not; box emptied or still holding the text; was it answered at once; was it replayed after the compaction.

26. **TYPE NOTHING** until the compaction finishes and any replay is done. Then type `/exit`.

27. Restore the constant and confirm it is clean:

    ```
    cd /Users/apenn/git-projects/auto-compact/auto-compact-claude
    git checkout hooks/lib/constants.ts
    git diff --stat
    ```

    You should see: no output from `git diff --stat`.

## Part 7: Haiku pass

Opus 5.5 passed the first run. Haiku is your default model, so repeat the main run with it, in its own folder and debug file.

28. In terminal B:

    ```
    cd /Users/apenn/git-projects/auto-compact/auto-compact-claude
    rm -f /private/tmp/auto-compact-e2e-haiku/debug.log
    bash tests/e2e/make-fixtures.sh /private/tmp/auto-compact-e2e-haiku haiku
    ```

    Paste the printed command (it ends with `--model haiku`) into the session terminal and repeat steps 4 to 17.

29. Watch for these four things and write down any that fail:

    - Haiku calls the handoff skill rather than answering in prose.
    - Its reply is only the marker lines.
    - The `HANDOFF-READY:` line is bare: no list number, no backticks, no trailing explanation.
    - After the compaction it starts no work on its own (this run gives no go-ahead).

30. Grade it. The folder name differs, so the transcript folder does too:

    ```
    ls -t ~/.claude/projects/-private-tmp-auto-compact-e2e-haiku/*.jsonl | head -1
    node tests/e2e/check.mjs /private/tmp/auto-compact-e2e-haiku/debug.log <handoff file> <transcript file>
    ```

    A Haiku failure is a finding for the skill or ask text, not a stop. Send the output and your notes to the controller.
