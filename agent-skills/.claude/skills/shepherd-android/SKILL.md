---
name: shepherd-android
description: How to build an Android app and check it on an emulator inside a sandboxed Shepherd session - starting the session's own adb server and emulator, installing the app, taking a screenshot, shutting the emulator down. Applies only when `$SHEPHERD_ANDROID_EMULATOR_PORT` is set. Load before running an emulator, adb or an Android Gradle build in this session.
---

# Android SDK in a Shepherd sandbox

```sh
[ -n "$SHEPHERD_ANDROID_EMULATOR_PORT" ] && echo available || echo unavailable
```

**Unavailable** means the repo's "Android SDK in the sandbox" switch is off, or the session is not
sandboxed. In a sandbox without the switch neither the SDK nor `/dev/kvm` exists: tell the operator
to turn it on (repo settings → Agent) and resume the session. Don't download an SDK.

## What you have

- `ANDROID_HOME`, `JAVA_HOME`, `GRADLE_USER_HOME` and `PATH` are set. Use `./gradlew` as usual.
- The SDK is **read-only**. A missing platform, build-tools version or system image can't be
  installed from here: use an installed one (`ls "$ANDROID_HOME"/{platforms,build-tools}`), or tell
  the operator the exact `sdkmanager` package.
- Your own adb server, emulator ports, AVD directory and Gradle home. No other session's emulator
  and no USB device is visible.
- The AVD directory is emptied when the session stops. After a resume, create the AVD again.

## Run the app on an emulator

Start the adb server **before** the first emulator boot, so both use the same key. Pass the port,
otherwise the emulator takes one that adb here doesn't look at.

```sh
adb start-server
ABI=$(uname -m | sed s/aarch64/arm64-v8a/)
IMAGE=$(cd "$ANDROID_HOME" && ls -d system-images/*/*/"$ABI" | tail -1 | tr / ';')
echo no | avdmanager create avd -n app -k "$IMAGE"
nohup emulator -avd app -port "$SHEPHERD_ANDROID_EMULATOR_PORT" \
  -no-window -no-audio -no-boot-anim -no-snapshot >/tmp/emulator.log 2>&1 &
export ANDROID_SERIAL="emulator-$SHEPHERD_ANDROID_EMULATOR_PORT"
timeout 240 sh -c 'until [ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d "\r")" = 1 ]; do sleep 2; done' \
  || tail -20 /tmp/emulator.log
```

Then install, start and look:

```sh
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb shell am start -W -n <package>/<activity>
adb exec-out screencap -p >/tmp/screen.png
```

Open the screenshot and check it shows what you expect. `am start` succeeding doesn't mean the app
drew anything.

## Shut it down

An emulator takes several GB of memory. Run **one** at a time and stop it as soon as the check is
done:

```sh
adb emu kill
```

## When it fails

- `device unauthorized`: the emulator booted before the adb server ran. `adb emu kill`, then start
  over with `adb start-server`.
- `INSTALL_FAILED_INSUFFICIENT_STORAGE` or a hanging boot: delete the AVD
  (`avdmanager delete avd -n app`) and create it again.
- Gradle can't download in an autonomous session: the build's repositories are allowed, others are
  not. Name the blocked host to the operator (`self_status` → `egressBlocked`).
