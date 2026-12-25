# H-Tosho

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

People managing their own self-hosted Kavita manga and light-novel libraries.
Metadata cleanup and gallery discovery/downloads are both core jobs.

## Product Purpose

Help users identify series, improve titles, descriptions, tags, and covers,
and keep new library additions organized. Also help users discover and download
doujinshi, tune recommendations, and follow saved searches for new releases.

Success means users can maintain useful library metadata, understand proposed
changes before applying them, and find and track galleries through the same app.

## Positioning

H-Tosho is a companion to Kavita. Its existing mechanism connects external
metadata sources to a user's library, presents current and proposed metadata
for field-by-field review, and applies selected changes through background jobs.
Gallery discovery, downloads, recommendations, and watched searches complement
this library-management workflow. No competitive superiority claim is established.

## Operating Context

- Users run their own installation through Docker Compose or Node.js and sign
  in with an account belonging to that installation.
- Kavita connection setup uses a server address and an admin Auth Key. Container
  installations need an address reachable from inside the container.
- Desktop and mobile browsers access the same web application. The main areas
  are Home, Libraries, Discover, Tasks, and Settings.
- Typical library workflow: choose a library and series, identify a candidate,
  compare metadata, choose fields to update, and use Apply & Sync. Tasks exposes
  progress and warnings; uncertain new matches appear under Matches to review
  on Home.
- Typical discovery workflow: search or browse recommendations, preview a
  gallery, download selected results, and track progress. Watched searches
  collect new finds for users to review and choose to download.

## Capabilities and Constraints

The owner confirmed four durable requirements: preserve Kavita integration,
review before applying metadata, local data persistence, and desktop/mobile web
support.

`README.md` lists the features and `docs/guide.md` describes how each one
behaves. `GLOSSARY.md` holds the terms to use. For design work:

- Restores never silently overwrite: protected fields need an explicit unlock,
  and partial or interrupted outcomes need a fresh review, not a blind retry.
- One failing gallery source leaves the others' results visible.
- Tasks explains failures in plain language with the next step, and asks inline
  before stopping a task.

## Brand Commitments

The existing product name is H-Tosho. The app uses
`web/public/h-tosho-icon.png` as its brand mark. Existing interface copy is in
English and uses task-oriented terms such as Libraries, Needs review,
Apply & Sync, Discover, For you, Following, Tasks, and Settings.

## Evidence on Hand

The screenshots in `docs/screenshots/` show the actual interface with fictional
sample series and generated covers. Do not present sample data as measured
proof. There are no customer testimonials, adoption figures or performance
benchmarks.

## Product Principles

1. Treat metadata management and gallery discovery/downloads as core workflows.
2. Keep proposed metadata changes understandable and selectable before applying
   them; make uncertain automatic results available for review.
3. Preserve the connection between Kavita records and the files users manage.
4. Preserve local accounts, settings, history, and saved preferences across
   normal restarts and updates.
5. Keep core workflows usable in desktop and mobile browsers.

## Accessibility & Inclusion

Desktop and mobile web support is confirmed. The implementation already
includes keyboard focus handling, labeled controls, reduced-motion support,
and light/dark/system theme selection. Preserve these existing capabilities
when refining the interface.
