# Migration script

This [HomeyScript](https://homey.app/a/com.athom.homeyscript/) points your existing Flows at the
devices you paired in Anker Eufy. [Moving from the old apps](./migration#moving-flows-with-a-script)
explains what it does and what it leaves alone.

## How to run it

1. Pair your devices in **Anker Eufy** first, and keep the old apps **enabled**.
2. Install **HomeyScript** and open it at <https://my.homey.app/scripts>.
3. Make a new script, and paste the whole script below into it. The copy button is in the top-right
   corner of the code block.
4. Run it as it is. `softRun = true` is the default: nothing is saved, and the output shows which
   devices it paired and every change it would make.
5. When the output looks right, change `softRun` to `false` at the top of the script and run it again.
6. Remove the old apps once the final check at the end of the run reports no old devices left in any
   Flow.

The settings you may want to change are at the top of the script, under **CONFIGURATION**.

## The script

<<< ../docs/migrate-flows.homeyscript.js
