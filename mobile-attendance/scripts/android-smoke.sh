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
adb logcat -c
adb shell am start -W -n org.edenlifeng.attendance/.MainActivity
if [ "${2:-}" = 'first-launch-location' ]; then
  coordinates=''
  for i in $(seq 1 12); do
    sleep 2
    adb shell uiautomator dump /sdcard/attendance.xml >/dev/null || continue
    coordinates="$(adb shell cat /sdcard/attendance.xml | python3 -c '
import re
import sys
import xml.etree.ElementTree as tree

for node in tree.parse(sys.stdin).iter("node"):
    if node.get("resource-id", "").endswith(":id/permission_allow_foreground_only_button"):
        left, top, right, bottom = map(int, re.findall(r"\d+", node.attrib["bounds"]))
        print((left + right) // 2, (top + bottom) // 2)
        break
')"
    if [ -n "$coordinates" ]; then break; fi
  done
  if [ -z "$coordinates" ]; then
    echo 'The Android location permission prompt did not appear on first launch.'
    exit 1
  fi
  read -r tap_x tap_y <<< "$coordinates"
  echo 'First launch showed the Android location permission prompt.'
  adb shell input tap "$tap_x" "$tap_y"

  for i in $(seq 1 12); do
    sleep 2
    adb shell dumpsys activity activities > "$RUNNER_TEMP/attendance-activities.txt"
    if grep -E 'mResumedActivity|topResumedActivity' "$RUNNER_TEMP/attendance-activities.txt" | grep -q 'com.android.settings'; then
      echo 'Android opened Settings automatically for background location.'
      break
    fi
    if (( i == 12 )); then
      echo 'Android did not open Settings after foreground approval.'
      exit 1
    fi
  done

  adb shell pm grant org.edenlifeng.attendance android.permission.ACCESS_BACKGROUND_LOCATION
  adb shell input keyevent KEYCODE_BACK
  adb shell am start -W --activity-clear-top --activity-single-top -n org.edenlifeng.attendance/.MainActivity
fi

for i in $(seq 1 14); do
  sleep 3
  if adb shell uiautomator dump /sdcard/attendance.xml &&
    adb shell cat /sdcard/attendance.xml | grep -q 'Your profile'; then
    adb shell pidof org.edenlifeng.attendance
    echo 'Attendance registration screen rendered successfully.'
    exit 0
  fi
done
echo 'Attendance registration screen did not render'
adb shell dumpsys activity activities > "$RUNNER_TEMP/attendance-activities.txt"
grep -E 'mResumedActivity|topResumedActivity' "$RUNNER_TEMP/attendance-activities.txt" || true
adb shell cat /sdcard/attendance.xml | python3 -c 'import sys,xml.etree.ElementTree as t; print([(n.get("package"), n.get("text"), n.get("content-desc")) for n in t.parse(sys.stdin).iter("node") if n.get("text") or n.get("content-desc")][:30])' || true
exit 1
