import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import * as jdenticon from 'jdenticon';
import { EyeOff, Layers } from 'lucide-react';
import type { MarkerKind } from '../IndividualIdMap';

interface Props {
  show: boolean;
  onHide: () => void;
}

// Style maths mirrors applyMarkerStyle in IndividualIdMap — keep in sync.
export function DemoMarker({
  kind,
  status = 'pending',
  active = false,
  obscured = false,
  color = '#4F9DDE',
  seed = 'detweb-primary',
  outline,
}: {
  kind: MarkerKind;
  status?: 'pending' | 'accepted';
  active?: boolean;
  obscured?: boolean;
  color?: string;
  seed?: string;
  outline?: string;
}) {
  const size = 20;
  const shadows: string[] = [];
  if (active) shadows.push('0 0 0 3px #ff8c1a');
  if (status === 'accepted') {
    shadows.push(active ? '0 0 0 6px #27ae60' : '0 0 0 3px #27ae60');
  } else if (!active) {
    shadows.push('0 0 0 1px rgba(0, 0, 0, 0.45)');
  }
  const isShadow = kind === 'shadow';
  const identiconSvg =
    kind === 'primary' ? jdenticon.toSvg(seed, Math.round(size * 0.7)) : '';

  return (
    // Muted backdrop so proposed (white) and real (dark) borders both read correctly over aerial imagery.
    <div
      style={{
        width: 52,
        height: 52,
        borderRadius: 6,
        background: '#7c8a7c',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
    >
      <div style={{ position: 'relative', width: size, height: size }}>
        <div
          style={{
            width: size,
            height: size,
            borderRadius: '50%',
            background: color,
            boxSizing: 'border-box',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            border: outline
              ? `3px solid ${outline}`
              : isShadow
                ? '2px solid #ffffff'
                : '1px solid rgba(0, 0, 0, 0.7)',
            opacity: isShadow ? 0.75 : 1,
            boxShadow: shadows.join(', '),
          }}
          {...(kind === 'primary'
            ? { dangerouslySetInnerHTML: { __html: identiconSvg } }
            : {})}
        />
        {obscured && (
          <div
            style={{
              position: 'absolute',
              top: -5,
              right: -5,
              width: 16,
              height: 16,
              borderRadius: '50%',
              background: '#ffffff',
              border: '1px solid #1f2933',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              lineHeight: 0,
            }}
          >
            <EyeOff size={11} color='#1f2933' strokeWidth={2.75} />
          </div>
        )}
      </div>
    </div>
  );
}

export function Row({
  demo,
  label,
  children,
}: {
  demo: React.ReactNode;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className='mb-4 flex flex-row items-center gap-4'>
      <div>{demo}</div>
      <div>
        <strong>{label}</strong>
        <div style={{ opacity: 0.85, fontSize: 13 }}>{children}</div>
      </div>
    </div>
  );
}

export function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className='mb-6'>
      <h6
        className='mb-4'
        style={{
          textTransform: 'uppercase',
          letterSpacing: 0.5,
          fontSize: 12,
          opacity: 0.7,
        }}
      >
        {title}
      </h6>
      {children}
    </section>
  );
}

export function HelpModal({ show, onHide }: Props) {
  return (
    <Dialog open={show} onOpenChange={(o) => !o && onHide()}>
      <DialogContent size='lg' centered scrollable>
        <DialogHeader closeButton>
          <DialogTitle>How ChainLinker works</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <p style={{ opacity: 0.85 }}>
            You are linking the same animal across an overlapping pair of images
            so it is only counted once. Here is everything on screen and how to
            drive it.
          </p>

          <Section title='Marker types'>
            <Row demo={<DemoMarker kind='primary' />} label='Primary'>
              A real annotation that owns the canonical identity. Shows a unique
              pattern (jdenticon) inside a dark border.
            </Row>
            <Row demo={<DemoMarker kind='secondary' />} label='Secondary'>
              A real annotation already linked into another annotation's
              identity. Dark border, no pattern — just a coloured dot.
            </Row>
            <Row demo={<DemoMarker kind='shadow' />} label='Proposed'>
              A position the system predicts for the animal but with no
              annotation yet. Distinct white border and slightly faded.
              Confirming it creates the real annotation. The ghost button in the
              toolbar hides these, except on the selected candidate.
            </Row>
            <Row demo={<DemoMarker kind='primary' obscured />} label='Obscured'>
              An eye-off badge in the top-right corner. The object <em>is</em>{' '}
              physically in this image, but something in front of it blocks the
              view — for example an animal standing behind a tree. The marker
              still sits at the object's real position on the map; toggle the
              flag from the marker's popup. This is <em>not</em> the same as
              out-of-view (explained below).
            </Row>
          </Section>

          <Section title='Markers outside the task'>
            <Row
              demo={
                <DemoMarker kind='primary' color='#E0A33D' seed='other-label' />
              }
              label='Informational marker'
            >
              A marker in its own label's colour belongs to another label. It is
              shown only so you can see that animal is already marked — it is{' '}
              <strong>not part of this task</strong> and is ignored by linking,
              accepting and pair completion. You can still drag it, or use its
              popup to change its label or delete it. Changing its label to the
              label you are working on brings it (and the rest of its chain)
              into the workflow as a normal marker.
            </Row>
            <p style={{ opacity: 0.85, fontSize: 13, marginBottom: 0 }}>
              Markers of your label that fall outside the other image's overlap
              look normal but are left out of matching and pair completion too.
              If the animal moved and is visible on the other image anyway,
              select it and <strong>Ctrl/⌘ + left-click</strong> it there to
              link them manually.
            </p>
          </Section>

          <Section title='Selection & status'>
            <Row demo={<DemoMarker kind='primary' active />} label='Selected'>
              Orange ring — this is the active marker. Keyboard actions and
              manual links apply to it.
            </Row>
            <Row
              demo={<DemoMarker kind='primary' status='accepted' />}
              label='Accepted'
            >
              Green ring — the pair is linked and counted. Done.
            </Row>
            <Row
              demo={<DemoMarker kind='primary' outline='#a855f7' />}
              label='Blocked link'
            >
              Purple border — a link was refused because it would merge two
              chains that conflict. Press <strong>Esc</strong> to clear it.
            </Row>
            <Row
              demo={<DemoMarker kind='primary' outline='#dc2626' />}
              label='Duplicate'
            >
              Red border — this animal's chain already has another annotation on
              the same image. One of them is likely a mistake.
            </Row>
          </Section>

          <Section title='Map controls'>
            <div className='mb-4 flex flex-row items-center gap-4'>
              <div
                style={{
                  width: 52,
                  height: 52,
                  borderRadius: 6,
                  background: '#ffffff',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <Layers size={20} color='#333' strokeWidth={2.5} />
              </div>
              <div>
                <strong>Toggle homography overlay</strong>
                <div style={{ opacity: 0.85, fontSize: 13 }}>
                  Projects the other image of the pair onto this one as an
                  outline + grid, so you can see where an animal on the other
                  image should fall here. Toggle it on while hunting for a
                  match, off when it gets in the way.
                </div>
              </div>
            </div>
            <p style={{ opacity: 0.85, fontSize: 13 }}>
              Clicking an empty spot adds a new annotation there and selects it.
              Dragging a real marker saves its new position straight away; a
              proposed marker's position is kept until you accept it. Hover a
              marker for its popup: comment, view its chain, split the chain
              from here, mark it obscured, change its label or delete it (just
              this one or the whole chain). The image name at the top of each
              map copies when clicked.
            </p>
          </Section>

          <Section title='Out-of-view annotations'>
            <p style={{ opacity: 0.85, fontSize: 14 }}>
              Out-of-view (OOV) is the <em>opposite</em> of obscured: the object
              is <strong>not in this frame at all</strong>. The same animal was
              captured in nearby images, but plane roll (or similar camera
              geometry) means it physically falls outside this frame.
            </p>
            <p style={{ opacity: 0.85, fontSize: 14, marginBottom: 0 }}>
              To create one, hover a proposed (white-bordered) marker whose
              partner exists on the other image, then choose{' '}
              <strong>Move to OOV</strong> from its popup. The proposed marker
              is converted into an OOV linked to its partner. Because OOVs have
              no position they don't show on the map — they appear as cards in
              the <strong>side panel for that image</strong>, where you can
              still delete one if you change your mind.
            </p>
          </Section>

          <Section title='The Space-key workflow'>
            <ol style={{ opacity: 0.9, fontSize: 14, paddingLeft: 18 }}>
              <li className='mb-2'>
                Press <strong>Space</strong>. The next candidate becomes active
                (orange), and the maps pan to it if it is off screen. Drag the
                real marker and the proposed marker to line them up precisely.
              </li>
              <li className='mb-2'>
                Press <strong>Space</strong> again to <strong>accept</strong>{' '}
                the pair (green ring) — the two markers are now linked, and
                focus moves to the nearest candidate that still needs attention.
              </li>
            </ol>
            <p style={{ opacity: 0.85, fontSize: 14 }}>
              <strong>Manual linking:</strong> select a marker (orange ring),
              then on the <em>other</em> image{' '}
              <strong>Ctrl/⌘ + left-click</strong> a real marker. You are asked
              to confirm, and the link is saved straight away. This works when
              the selected marker has no real partner yet; two markers that are
              both already real can't be re-linked this way.
            </p>
            <p style={{ opacity: 0.85, fontSize: 14 }}>
              <strong>Herd pairing:</strong> when a herd moved between the two
              images, press the lasso button in the toolbar and click points
              around the herd on each image (double-click or Enter closes the
              shape), then click <strong>Propose pairs</strong>. Each animal is
              proposed with the partner closest to where its neighbours'
              movement puts it, so the herd may move unevenly. Nothing is linked
              yet: check and accept the proposals with <strong>Space</strong> as
              usual. Pairs with a dashed amber border are uncertain (for example
              two spare animals joined) and come last. After accepting the pairs
              you are sure of, <strong>Re-pair the rest</strong> pairs the
              remaining animals again, which gets more of them right. Existing
              links are kept, and <strong>Discard proposals</strong> goes back
              to the normal ones.
            </p>
            <p style={{ opacity: 0.85, fontSize: 14, marginBottom: 6 }}>
              <strong>Keyboard shortcuts</strong>
            </p>
            <ul
              style={{
                opacity: 0.9,
                fontSize: 14,
                paddingLeft: 18,
                marginBottom: 0,
              }}
            >
              <li>
                <strong>Space</strong> — focus the next candidate, or accept the
                focused one.
              </li>
              <li>
                <strong>←/→</strong> — move focus to the previous or next
                candidate. Clicking a marker focuses it too.
              </li>
              <li>
                <strong>Esc</strong> — clear the focused candidate.
              </li>
              <li>
                <strong>Hold Tab</strong> — hide all markers and overlays to see
                the imagery underneath.
              </li>
              <li>
                <strong>Ctrl+←/→</strong> — previous or next image pair in the
                current camera row.
              </li>
            </ul>
          </Section>

          <Section title='Toolbar'>
            <ul
              style={{
                opacity: 0.9,
                fontSize: 14,
                paddingLeft: 18,
                marginBottom: 0,
              }}
            >
              <li>
                <strong>Help</strong> opens this guide;{' '}
                <strong>collapse</strong> hides the toolbar's details and the
                progress bar.
              </li>
              <li>
                <strong>Arrows</strong> move to the previous or next image pair.
              </li>
              <li>
                <strong>Matches accepted</strong> counts this pair's accepted
                matches.
              </li>
              <li>
                <strong>Pairing settings</strong> set the pairing radius: a
                match is only proposed when its partner lands within this many
                image pixels. The active marker shows a ring at that radius.
              </li>
              <li>
                <strong>Edit homography</strong> opens this pair's alignment for
                fixing; <strong>Share</strong> copies a link to this pair.
              </li>
              <li>
                <strong>Save &amp; Exit</strong> returns to Jobs. Accepted links
                are already saved.
              </li>
            </ul>
          </Section>

          <Section title='Navigating pairs'>
            <p style={{ opacity: 0.85, fontSize: 14 }}>
              Move between image pairs with the toolbar arrows, or click a dot
              in the <strong>progress bar</strong>: green pairs are done, yellow
              ones still need attention, and a white outline marks the current
              pair. There is a row for each camera, plus rows for pairs that
              span two cameras.
            </p>
            <p style={{ opacity: 0.85, fontSize: 14 }}>
              Accepted links are saved as you go. If you leave a pair with
              matches you haven't accepted, you'll be asked to confirm, and
              those matches won't be linked.
            </p>
            <p style={{ opacity: 0.85, fontSize: 14, marginBottom: 0 }}>
              <strong>Simple view</strong> is on by default: it shows the pairs
              that still need your attention, the three pairs on each side, and
              any pairs captured in between. Turn it off to see every pair in
              the transect.
            </p>
          </Section>

          <Section title='Finishing a pair'>
            <p style={{ opacity: 0.85, fontSize: 14, marginBottom: 0 }}>
              When you finish a pair and another pair still needs attention, a
              dialog offers to take you there — preferring an earlier pair you
              skipped — or you can stay on the current pair.
            </p>
          </Section>

          <Section title='Reunion review'>
            <p style={{ opacity: 0.85, fontSize: 14 }}>
              When every direct image pair is finished, the system scans for{' '}
              <strong>reunions</strong>: image pairs further along the transect
              where an animal you were tracking may have reappeared after going
              out of view. If any are found a dialog appears (you can't skip it)
              and you're taken through them just like normal pairs — with an
              orange banner at the top for the rest of the session so you know
              which phase you're in.
            </p>
            <p style={{ opacity: 0.85, fontSize: 14, marginBottom: 0 }}>
              Finishing a reunion round may merge chains and expose new
              reunions, so the system re-checks each time. Only when nothing new
              is found does the transect actually complete.
            </p>
          </Section>

          <Section title='Working alongside others'>
            <p style={{ opacity: 0.85, fontSize: 14, marginBottom: 0 }}>
              Concurrency is handled by isolating transects. The transect you
              are looking at now is <strong>yours</strong> — no one else can
              touch it while you work. It is only released back to the worker
              pool for someone else to continue if you go{' '}
              <strong>30 minutes</strong> without clicking or typing (moving the
              mouse doesn't count).
            </p>
          </Section>
        </DialogBody>
        <DialogFooter>
          <Button variant='primary' onClick={onHide}>
            Got it
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
