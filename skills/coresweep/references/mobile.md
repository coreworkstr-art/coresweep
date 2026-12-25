# Mobile apps

## Android

Works on Windows, macOS and Linux with the Android SDK, a system image and hardware acceleration.

```sh
npx coresweep doctor           # shows what is missing
npx coresweep setup android    # installs Appium from a lock file into ~/.coresweep
npx coresweep device start     # boots a private emulator on port 5580
```

```json
{
  "mobile": { "platform": "android", "app": "app/build/outputs/apk/debug/app-debug.apk", "device": "emulator-5580" }
}
```

Then call `sweep_start` with `platform: "mobile"`, or run `npx coresweep mobile`. Stop the emulator with `npx coresweep device stop`.

The emulator has its own directory and never touches the user's virtual devices. Set `device` whenever more than one device is connected: the app's data is cleared before every step.

## iOS

Needs macOS with Xcode. Build the app for the simulator and point `app` at the `.app` directory.

```sh
npx coresweep setup ios
```

```json
{
  "mobile": { "platform": "ios", "app": "build/Build/Products/Debug-iphonesimulator/MyApp.app", "device": "<simulator UDID>" }
}
```

## Network

On the web CoreSweep judges every request. In a native app it cannot see them, so the emulator is offline by default. An app that needs its server will show its offline screens.

`"network": "on"` keeps the connection. Then controls with an unclear effect, such as "Submit", "Save" or "Next", are blocked, because nobody could stop the request. A person can permit them with `"allow": ["unknown"]`. Use it only with a disposable test backend, and let the user make that choice. The setting needs a person's approval through `npx coresweep approve`.

A scenario can take the device offline. `offline: false` only works with `"network": "on"`. It fails if the scenario has used a control with an unclear effect in the meantime, because the app could then send what it had to keep back. The next scenario starts with cleared app data.

The iOS simulator shares the network of the Mac and cannot be taken offline, so the same controls are always blocked there.

## What is checked

Crashes and freezes, dead controls, missing labels, touch targets below 48 dp or 44 pt, leaked placeholders, input that disappears, data lost on rotation, long and unusual text, returning from the background, and the back button.
