# EdenLife Attendance

Native Android and iPhone app. Workers and leaders register on the phone with their first name, last name, and position. Members see their own arrival history. Authorized attendance admins sign in separately to see all arrivals.

## Backend and pilot

1. Create a dedicated Supabase project and apply [backend/schema.sql](backend/schema.sql). Enable anonymous sign-ins for member device sessions. Provision each named dashboard admin in Supabase Auth and add their user ID to attendance_admins via the SQL editor. Leader is a church position and grants no admin access.
2. Insert the verified Mainland (Ogudu) campus pin and a radius tested on site into attendance_campuses. Set enabled to true after checking the physical boundary. Leave additional campuses disabled until verified.
3. Copy .env.example to .env and fill in the project URL and publishable key. Provide the same public values to EAS. Keep all service-role credentials out of the app.
4. Install with npm ci, run npm run typecheck, and use EAS preview builds for physical Android and iPhone testing. iPhone internal distribution requires registered devices, or distribute a signed store build through TestFlight. Use production builds for the stores after the pilot and permissions review.

Check outside-to-inside entry with the screen locked, permission denied, poor/no network, reopening from inside, repeated entry, and date rollover in Lagos. Verify that member accounts can only read their own arrivals and an admin can see all arrivals. Launch requires signed builds, live backend setup, the verified campus boundary, and store distribution.

## Recording rules

The first arrival per member and campus on each Lagos calendar date is retained. The app timestamps the phone's geofence notification. The backend also records receipt time. Notifications can be delayed by the OS. The manual check-in captures a fresh location and requires a reading that fits within the campus boundary. The records store campus and time without GPS trails. An offline check-in stays on the phone and is retried on reopening or refresh. The backend accepts delayed submissions for up to seven days.

Member sessions are tied to the device installation. There is no cross-device recovery or verified roster matching in this pilot. A self-declared position is not an authorization grant. Geofence events are reported by the phone, so the records are unsuitable as independent proof for payroll or disciplinary decisions. Android may miss background arrivals after force-stop or on devices with aggressive battery restrictions. Pilot the manual check-in as a fallback.

The Academy web app and its data remain in place during the attendance pilot. Schedule its shutdown separately once the replacement is ready to distribute.
