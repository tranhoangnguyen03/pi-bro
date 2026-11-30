# Hero GIF for README.md. Record: DEMO=/tmp/pi-bro-demo REPO=$(pwd) vhs docs/tapes/demo.tape
# $DEMO holds agent/bro-settings.json (balanced, no preferences), agent/models.json
# (a placeholder local model so Pi starts quietly), and session.jsonl (a dense TypeScript
# reply). Shows current Simplify and BTW modals without polluting the main session.

Output docs/images/bro-demo.gif
Set Shell zsh
Set FontSize 16
Set Width 1280
Set Height 720
Set Padding 20
Set Theme "GitHub Dark"
Set TypingSpeed 65ms

Hide
Type "cd $DEMO/work && clear && PATH=$DEMO/bin:$PATH PI_CODING_AGENT_DIR=$DEMO/agent pi --offline --no-extensions --no-skills --no-prompt-templates --no-context-files --session $DEMO/session.jsonl -e $REPO/src/bro.ts" Enter
Sleep 5s
Show
Sleep 2.5s

Type "/bro simplify latest " Sleep 600ms Enter
Sleep 1.5s
Hide
Sleep 3s
Show
Sleep 5.5s
Escape
Sleep 1s

Type "/bro btw what is the smallest fix?" Sleep 600ms Enter
Sleep 1.5s
Hide
Sleep 3s
Show
Sleep 5.5s
Escape
Sleep 1s
Hide
Ctrl+C
Ctrl+C
