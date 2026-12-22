# UNED Study — Home Assistant App

UNED Study is a stable study application for Home Assistant OS. It is distributed as a Home Assistant **app** (formerly add-on) and opens inside Home Assistant through Ingress.

Each subject has exactly one study format: **test** or **flashcards**. The application deliberately does not mix both formats inside the same subject.

## Install

In Home Assistant OS:

1. Open **Settings → Apps → App store**.
2. Open the repositories menu.
3. Add:

   `https://github.com/antoniorani/ha-uned-study`

4. Install **UNED Study**.
5. Start it and enable **Show in sidebar**.

No HACS installation and no files under `custom_components` are required.

## Product philosophy

The study engine can be sophisticated; the interface should not be.

The home screen offers smart study, study by topic, last failed questions, and mock exams for test subjects. Smart study selects a finite set of up to 20 questions using the adaptive scheduler. Topic tests offer a choice of length; the last-failed mode selects all questions whose most recent graded attempt was incorrect, including mock exams. Questions are not repeated within these sessions.

Study feedback stays on the question. Sessions can be paused and resumed, and finishing opens a results summary. Subjects can be archived/restored and sorted independently by each user.

## Persistence

The app keeps mutable state in its persistent `/data` volume:

- SQLite study progress;
- active sessions;
- cached content;
- content synchronization metadata.

Each Home Assistant user is isolated by the authenticated Ingress user ID.

## Content

Study material remains separate in:

`https://github.com/antoniorani/uned-study-content`

The app synchronizes that repository automatically and validates content before activating it.
