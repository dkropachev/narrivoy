---
name: Narrivoy Back office
description: A catalog and production workspace with a petrol rail, cool canvas, and compact stage status.
colors:
  deep-teal: "#075e56"
  pressed-teal: "#074b47"
  pale-teal: "#e5f1ee"
  information-blue: "#3a5069"
  information-wash: "#edf1f7"
  warning-ink: "#7e420b"
  audience-forest: "#287e73"
  audience-periwinkle: "#9aa5cc"
  audience-ochre: "#bd9849"
  ink: "#162c33"
  muted-ink: "#50656a"
  petrol: "#102f37"
  rail-ink: "#e4f0ee"
  active-rail: "#275249"
  canvas: "#f1f5f4"
  surface: "#ffffff"
  divider: "#d8e4e1"
  control-line: "#cbdad7"
  control-ink: "#23433f"
  focus-teal: "#27786b"
  focus-mint: "#88d6c5"
  stage-neutral: "#edf2f1"
  stage-neutral-ink: "#3c5559"
  stage-blue: "#e8effa"
  stage-blue-ink: "#2d5283"
  stage-amber: "#faebd8"
  stage-amber-ink: "#79410a"
  stage-green: "#e3f1ea"
  stage-green-ink: "#205943"
typography:
  headline:
    fontFamily: "Hanken Grotesk, system-ui, sans-serif"
    fontSize: "35px"
    fontWeight: 670
    lineHeight: 1.17
    letterSpacing: "-0.035em"
  headline-mobile:
    fontFamily: "Hanken Grotesk, system-ui, sans-serif"
    fontSize: "28px"
    fontWeight: 670
    lineHeight: 1.17
    letterSpacing: "-0.035em"
  title:
    fontFamily: "Hanken Grotesk, system-ui, sans-serif"
    fontSize: "21px"
    fontWeight: 660
    lineHeight: 1.22
    letterSpacing: "-0.027em"
  section:
    fontFamily: "Hanken Grotesk, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 650
    lineHeight: 1.35
  body:
    fontFamily: "Hanken Grotesk, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.45
  table:
    fontFamily: "Hanken Grotesk, system-ui, sans-serif"
    fontSize: "13px"
    lineHeight: 1.45
  support:
    fontFamily: "Hanken Grotesk, system-ui, sans-serif"
    fontSize: "12px"
    lineHeight: 1.45
  status:
    fontFamily: "Hanken Grotesk, system-ui, sans-serif"
    fontSize: "11px"
    fontWeight: 630
    lineHeight: 1.45
rounded:
  segment: "2px"
  badge: "5px"
  control: "7px"
  inset: "8px"
  panel: "12px"
  dot: "50%"
spacing:
  inline: "8px"
  compact-gutter: "14px"
  panel-gutter: "16px"
  intermediate-gutter: "22px"
  workspace-gutter: "34px"
components:
  button-primary:
    backgroundColor: "{colors.deep-teal}"
    textColor: "{colors.surface}"
    rounded: "{rounded.control}"
    height: "40px"
    padding: "8px 13px"
  button-primary-hover:
    backgroundColor: "{colors.pressed-teal}"
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.control-ink}"
    rounded: "{rounded.control}"
    height: "40px"
    padding: "8px 13px"
  button-quiet:
    backgroundColor: "transparent"
    textColor: "{colors.control-ink}"
    rounded: "{rounded.control}"
    height: "40px"
    padding: "8px 13px"
  field:
    backgroundColor: "{colors.surface}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    height: "38px"
    padding: "8px 10px"
  surface-panel:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.panel}"
  nav-item-active:
    backgroundColor: "{colors.active-rail}"
    rounded: "{rounded.control}"
    height: "42px"
    padding: "8px 11px"
  stage-badge:
    backgroundColor: "{colors.stage-neutral}"
    textColor: "{colors.stage-neutral-ink}"
    typography: "{typography.status}"
    rounded: "{rounded.badge}"
    padding: "4px 7px"
  stage-badge-processing:
    backgroundColor: "{colors.stage-blue}"
    textColor: "{colors.stage-blue-ink}"
  stage-badge-blocked:
    backgroundColor: "{colors.stage-amber}"
    textColor: "{colors.stage-amber-ink}"
  stage-badge-published:
    backgroundColor: "{colors.stage-green}"
    textColor: "{colors.stage-green-ink}"
  milestone-trigger:
    rounded: "{rounded.control}"
    height: "37px"
    padding: "3px 3px 4px"
  milestone-panel:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.panel}"
    padding: "14px 15px 10px"
---

# Design System for Narrivoy Back office

## Overview

**Creative North Star: "The editorial workbench"**

The back office gives administrators a stable place to find titles and act on them. Use the Narrivoy name and book mark in the petrol navigation. Keep the working canvas cool and the content surfaces white so the title, selected row, and next action are easy to find.

Use compact type and fine dividers for inventory and metadata. Give manuscript intake and editorial work room for labels, instructions, and working media. Stage colors and the checkpoint track communicate the state of production.

**Key Characteristics**

- Petrol navigation and a cool canvas with white working panels.
- Titles and authors before administrative metadata.
- Compact status labels with a ten-segment checkpoint track.
- Border and tint changes for selection, with visible keyboard focus.

## Colors

### Primary

- **Deep teal** fills the primary action and underlines the active tab. **Pressed teal** darkens the primary button on hover and colors text links.
- **Pale teal** marks the selected row and provides background feedback for quiet controls.

### Secondary

- **Information blue and wash** label informational notes. **Warning ink** is used for operational errors and attention states.
- **Stage neutral** marks sourced items. **Stage blue** marks queued or processing items and runs ready for review. **Stage amber** marks blocked runs and approval requests. **Stage green** marks staged and published items. Each pairs a quiet fill with darker text.

### Tertiary

- **Audience forest**, **audience periwinkle**, and **audience ochre** identify Boys / men, Girls / women, and Other in coverage charts. Keep the legend, totals, and labeled breakdown available with the chart.

### Neutral

- **Ink** and **muted ink** separate titles and task data from bylines, hints, and metadata.
- **Petrol** establishes navigation, **rail ink** carries its labels, and **active rail** distinguishes the current destination.
- **Canvas**, **surface**, and **divider** establish the workspace, white panels, and boundaries. **Control line** and **control ink** belong to outlined controls.
- **Focus teal** outlines focused controls in the workspace. **Focus mint** outlines focused controls inside the rail.

**The Labeled Status Rule.** Pair operational color with visible status text. Keep the completed count beside the checkpoint track and the status of each checkpoint in its detail list.

## Typography

Use the locally hosted variable Hanken Grotesk (400–750) across the interface, with a system sans-serif fallback.

- **Page headings** (35px, 670) carry the task name. Compact page headings use 28px.
- **Panel headings** (21px, 660) name the selected record or panel. Compact panel headings use 19px. **Section headings** (15px, 650) identify the next level within a panel.
- **Body copy** (14px, 1.45 line height) carries instructions in measure up to 70ch. **Table copy** (13px) supports scanning, with title buttons at weight 640.
- **Supporting text** (12px) carries metadata and hints. Status badges, table headers, and bylines can use 11px.

**The Tabular Figures Rule.** Use tabular numerals for counts, table values, and checkpoint totals so changing values keep a steady rhythm.

## Layout

The desktop workspace places a sticky, full-height rail (222px) beside a white breadcrumb bar and a centered content area (1650px maximum). Use a page title and short introduction, with the main action alongside when space permits. Catalog uses a flexible list and a sticky detail panel (32% of the grid with a 283px minimum), with a 17px gap. Runs places a list alongside a wider work area. The editorial library pairs a narrow book picker with a flexible editor.

- **At 1150px and below**, narrow the rail to 178px, switch workspace side padding from 34px to 22px, and tighten table and panel gaps.
- **At 950px and below**, use one-column list and detail layouts. Catalog starts on the list and opens detail when a title is chosen. Move focus to the detail heading and return it to the title on Back. Disable sticky detail positioning.
- **At 850px and below**, stack the editorial library and its scene preview.
- **At 720px and below**, show a short scroll hint for the wide coverage and sales tables.
- **At 680px and below**, turn the rail into a compact header with wrapping icon-and-text navigation. Use 14px workspace gutters, a full-width search field, wrapping filters, and one-column manuscript fields. Keep title and progress in the Catalog table. Age and audience remain available in title details.
- **At 600px and below**, open the progress panel within 12px of the bottom and both sides, with internal scrolling for a long list.

**The Table Rhythm Rule.** Keep filtering above results and the count with navigation below them. Use a tinted header, horizontal row dividers, and a pale fill for the selected row. Let dense tables scroll within their own region where needed.

## Elevation & Depth

Use a flat hierarchy of petrol navigation, cool canvas, white panels, and state tints. Give each panel a fine border. Use a stronger border on the progress overlay to separate it from the table when it opens above the workspace. Modal confirmations dim the background with a translucent petrol backdrop.

## Shapes

Round controls and rail items (7px), inset notes and subgroups (8px), and working panels (12px). Stage badges use small rectangular corners (5px) with a round status dot. Checkpoint segments use a small radius (2px); checklist markers are circular. Use drawn stroke icons sized to the control, generally 19px in the workspace and smaller in compact navigation.

## Components

### Buttons and fields

Primary buttons use a solid teal fill and white text. Secondary buttons use white with a visible control border. Quiet buttons use a transparent resting surface and pick up pale teal on hover. Keep text labels on task actions, compact the icon-only variants, and label them for assistive technology. Buttons show a disabled state when an action is unavailable.

Fields use a white fill, fine border, and compact radius. Keep native search, select, file, checkbox, and range controls where they match the task. Reinforce focused fields with a stronger border and use a visible 3px focus outline with a 3px offset for keyboard navigation. Move focus to the heading of the active manuscript step and keep inactive steps out of the tab order.

### Navigation and panels

Use the Narrivoy mark above grouped destinations on desktop. Keep a visible label beside each icon and mark the current destination with a tinted background and `aria-current`. Within a panel, use labeled buttons with a teal underline for the active view and expose the choice through `aria-pressed`. Use borders to divide panel headings, results, and related sections. Include a skip link to the workspace and use status regions for asynchronous results.

### Bundle review and approvals

Keep Manuscript, Illustration, and Audio in labeled story views. Preserve line breaks and a readable measure (65ch) for review text, keep native audio controls, and pause playback when an operator moves to another view. Use a native modal confirmation before an operator spends a narration download credit and focus Cancel when it opens.

### Stage badge and checkpoint progress

Catalog and Runs share a progress control with a labeled stage badge, a completed count, and ten segments. The segments represent manuscript extraction, story sections, production plan, translation, illustrations, narration, sound effects, background music, audio timing and mix, and the review bundle. Show each checkpoint's state independently so concurrent work can appear anywhere in the track. Count Done and Not needed toward completion. Distinguish Waiting from Unrecorded and identify when a title has no manuscript run.

Mouse hover on wider screens and keyboard focus reveal the contextual panel. Click or tap keeps it open and moves focus to the panel heading. Let the pointer cross between the control and panel before dismissing it. Close on an outside pointer press. Escape and the explicit Close control dismiss the panel and return focus to its trigger. Anchor the panel above or below the trigger as space permits and place it at the bottom on phones. The trigger exposes its title, count, overall stage, and expanded state to assistive technology.

The full run view shows the same checklist with checkpoint messages. The contextual panel shows details for running, blocked, and approval checkpoints. As polling returns new data, update the open panel in place. When the worker is unavailable, label the data as last recorded and explain how to regain access to approvals and the bundle. Update views immediately. The coverage bar adjusts in 190ms with ease-out and respects reduced-motion settings.

## Do's and Don'ts

### Do

- Do keep titles, state, and the next action visible while the surrounding layout adapts.
- Do pair selection and focus styling with native controls and semantic state.
- Do keep coverage totals and checkpoint status readable independently of their colors.

### Don't

- Don't interpolate checkpoint progress or imply that stages always finish in sequence.
- Don't present recorded status as current worker activity.
