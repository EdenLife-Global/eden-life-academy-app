#!/usr/bin/env bash
set -euo pipefail
sdk="${ANDROID_HOME:-/usr/local/lib/android/sdk}"
export PATH="$sdk/platform-tools:$sdk/emulator:$sdk/cmdline-tools/latest/bin:$PATH"
export ANDROID_USER_HOME="$RUNNER_TEMP/attendance-android"
export ANDROID_EMULATOR_HOME="$ANDROID_USER_HOME"
export ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd"
mkdir -p "$ANDROID_AVD_HOME"
image='system-images;android-35;google_apis;x86_64'
sdkmanager platform-tools emulator "$image"
sudo chmod a+rw /dev/kvm
emulator -accel-check
printf 'no\n' | avdmanager create avd --force --name attendance --package "$image" --device pixel_6 --path "$ANDROID_AVD_HOME/attendance.avd"
avdmanager list avd
emulator -list-avds | grep -Fx attendance
adb start-server
emulator -avd attendance -no-window -no-audio -no-boot-anim -no-snapshot -gpu swiftshader -verbose > "$RUNNER_TEMP/attendance-emulator.log" 2>&1 &
emulator_pid=$!
cleanup() {
  result=$?
  if (( result != 0 )); then
    tail -100 "$RUNNER_TEMP/attendance-emulator.log"
    adb devices -l
    timeout 8 adb logcat -d -s AndroidRuntime ReactNativeJS || true
  fi
  kill "$emulator_pid" 2>/dev/null || true
}
trap cleanup EXIT
for i in $(seq 1 60); do
  kill -0 "$emulator_pid"
  if [ "$(timeout 5 adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r' || true)" = 1 ]; then
    break
  fi
  if (( i == 60 )); then
    echo 'Android did not complete boot'
    exit 1
  fi
  sleep 3
done
adb shell input keyevent 82
adb install "${1:?APK path required}"
find_control() {
  local attribute="$1" value="$2"
  adb shell uiautomator dump /sdcard/attendance.xml >/dev/null || return
  adb shell cat /sdcard/attendance.xml | python3 -c '
import re
import sys
import xml.etree.ElementTree as tree

attribute, value = sys.argv[1:]
for node in tree.parse(sys.stdin).iter("node"):
    if node.get(attribute, "").endswith(value):
        left, top, right, bottom = map(int, re.findall(r"\d+", node.attrib["bounds"]))
        print((left + right) // 2, (top + bottom) // 2)
        break
' "$attribute" "$value"
}

wait_for_control() {
  local coordinates
  for _ in $(seq 1 12); do
    coordinates="$(find_control "$1" "$2")" || continue
    if [ -n "$coordinates" ]; then
      printf '%s\n' "$coordinates"
      return
    fi
    sleep 2
  done
  return 1
}

adb logcat -c
adb shell am start -W -n org.edenlifeng.attendance/.MainActivity
if [ "${2:-}" = 'first-launch-location' ]; then
  if ! coordinates="$(wait_for_control resource-id ':id/permission_allow_foreground_only_button')"; then
    echo 'The Android location permission prompt did not appear on first launch.'
    exit 1
  fi
  read -r tap_x tap_y <<< "$coordinates"
  echo 'First launch showed the Android location permission prompt.'
  adb shell input tap "$tap_x" "$tap_y"

  if ! coordinates="$(wait_for_control text 'Allow background location')"; then
    echo 'The app did not show the background location permission trigger.'
    exit 1
  fi
  read -r tap_x tap_y <<< "$coordinates"
  adb shell input tap "$tap_x" "$tap_y"

  for i in $(seq 1 12); do
    sleep 2
    adb shell dumpsys activity activities > "$RUNNER_TEMP/attendance-activities.txt"
    if grep -E 'mResumedActivity|topResumedActivity' "$RUNNER_TEMP/attendance-activities.txt" | grep -q 'com.android.settings'; then
      echo 'The in-app permission button opened Android Settings.'
      break
    fi
    if (( i == 12 )); then
      echo 'Android did not open Settings from the background permission trigger.'
      exit 1
    fi
  done

  adb shell pm grant org.edenlifeng.attendance android.permission.ACCESS_BACKGROUND_LOCATION
  adb shell input keyevent KEYCODE_BACK
fi

for i in $(seq 1 14); do
  sleep 3
  if adb shell uiautomator dump /sdcard/attendance.xml &&
    adb shell cat /sdcard/attendance.xml | grep -q 'Your profile'; then
    adb shell pidof org.edenlifeng.attendance
    if adb logcat -b crash -d | grep -F 'Process: org.edenlifeng.attendance'; then
      echo 'The Android app crashed during the permission flow.'
      exit 1
    fi
    echo 'Attendance registration screen rendered successfully.'
    exit 0
  fi
done
echo 'Attendance registration screen did not render'
exit 1
