# Changelog

Notable changes to Eurorails, written for players. Each week of changes gets
its own section, newest first, grouped in the style of
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## Week of 2026-12-06 to 2026-12-12

### Changed

- **Snow blocks building out of snowed-in mileposts, not just into them.**
  Track can no longer be built from a mountain (or, for the Torino card,
  alpine) milepost inside the Snow area, even when your network already
  reaches it. Building there resumes once the Snow clears. This applies to
  bots too. ([#375](https://github.com/jeffgabriel/eurorails_ai/pull/375))
- **Bots build into major cities more cheaply.** When a bot's track reaches
  a major city, it now draws that last section out from the city whenever
  that costs less, saving up to 4M, and can spend the savings the same turn.
  ([#373](https://github.com/jeffgabriel/eurorails_ai/pull/373))

### Fixed

- **Crossgrades can share a turn with track building.** A crossgrade (5M)
  now leaves up to 15M for track that turn, built before or after it. A full
  upgrade (20M) still takes the place of building for the whole turn.
  ([#376](https://github.com/jeffgabriel/eurorails_ai/pull/376))
- **Ferry crossings to a port with no track of yours.** A train waiting at a
  ferry port can now cross when no track touches the far port (for example
  Stranraer to Belfast). The far port can be clicked again, and a click on
  the port you are already standing on no longer uses up your crossing.
  ([#372](https://github.com/jeffgabriel/eurorails_ai/pull/372))
- **Restarting clears mercy-rule debt.** Restarting a player now resets money
  borrowed under the mercy rule along with the rest of their position.
  ([#370](https://github.com/jeffgabriel/eurorails_ai/pull/370))

### Security

- Updated several third-party libraries to close published security
  advisories. ([#371](https://github.com/jeffgabriel/eurorails_ai/pull/371))
