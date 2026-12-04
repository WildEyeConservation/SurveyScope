import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Camera,
  ChevronLeft,
  ChevronRight,
  Lock,
  LockOpen,
  Map as MapIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';
import {
  DemoMarker,
  Row,
  Section,
} from '../individual-id/components/HelpModal';
import { ATTENTION_COLOR, DONE_COLOR } from '../individual-id/utils/completion';

const text = { opacity: 0.85, fontSize: 14 };

function Tile({
  background = '#ffffff',
  children,
}: {
  background?: string;
  children: ReactNode;
}) {
  return (
    <div
      className='flex shrink-0 items-center justify-center gap-0.5'
      style={{ width: 52, height: 52, borderRadius: 6, background }}
    >
      {children}
    </div>
  );
}

function Dot({
  color,
  size = 8,
  ring = 1,
}: {
  color: string;
  size?: number;
  ring?: number;
}) {
  return (
    <span
      className='inline-block rounded-full'
      style={{
        width: size,
        height: size,
        background: color,
        boxShadow: `0 0 0 ${ring}px #ffffff`,
      }}
    />
  );
}

export function HelpModal({
  show,
  onHide,
}: {
  show: boolean;
  onHide: () => void;
}) {
  return (
    <Dialog open={show} onOpenChange={(o) => !o && onHide()}>
      <DialogContent size='lg' centered scrollable>
        <DialogHeader closeButton>
          <DialogTitle>How Herd Linker works</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <p style={{ opacity: 0.85 }}>
            Each herd here was seen on one transect and possibly again on the
            next, because it moved between passes. Decide whether the two
            sightings are the same herd so it is only counted once. The left
            image is the first sighting and the right image the later one. Each
            opens on the image that shows the most of the herd.
          </p>

          <Section title='Markers'>
            <Row
              demo={<DemoMarker kind='primary' active />}
              label='Herd animal'
            >
              Orange border: this annotation belongs to the herd being checked.
            </Row>
            <Row
              demo={<DemoMarker kind='secondary' active />}
              label='Herd animal, seen again'
            >
              Orange border without a pattern: the same animal as a herd
              annotation on another image.
            </Row>
            <Row
              demo={<DemoMarker kind='primary' seed='not-in-herd' />}
              label='Not in this herd'
            >
              No orange border: another annotation on the image, shown for
              context only. Markers in another colour belong to another label.
            </Row>
            <p style={text}>
              Hold <strong>Tab</strong> to hide every marker and see the animals
              underneath.
            </p>
          </Section>

          <Section title='Moving along a transect'>
            <Row
              demo={
                <Tile>
                  <ChevronLeft size={18} color='#333' />
                  <ChevronRight size={18} color='#333' />
                </Tile>
              }
              label='Previous and next image'
            >
              The arrows in the bar at the bottom of each image step along that
              image's transect in time order, across all cameras. The bar shows
              the sighting time and how far along the transect you are.
            </Row>
            <Row
              demo={
                <Tile>
                  <Camera size={16} color='#333' />
                  <LockOpen size={16} color='#333' />
                </Tile>
              }
              label='All cameras'
            >
              The arrows visit every camera's images in turn.
            </Row>
            <Row
              demo={
                <Tile background='var(--primary)'>
                  <Camera size={16} color='#ffffff' />
                  <Lock size={16} color='#ffffff' />
                </Tile>
              }
              label='One camera'
            >
              Click the camera button to stay on the current camera. Click it
              again to go back to all cameras.
            </Row>
          </Section>

          <Section title='Map'>
            <Row
              demo={
                <Tile background='#4E5D6C'>
                  <MapIcon size={18} color='#f8f9fa' />
                </Tile>
              }
              label='Show where these images are'
            >
              Opens a small map in the bottom-left corner with both transects on
              it.
            </Row>
            <Row
              demo={
                <Tile background='#e8e4d8'>
                  <Dot color='#2563eb' size={5} />
                  <Dot color='#2563eb' size={5} />
                  <span className='mx-1'>
                    <Dot color='#2563eb' size={14} ring={3} />
                  </span>
                  <Dot color='#2563eb' size={5} />
                </Tile>
              }
              label='First sighting transect'
            >
              Blue dots are the images on the first sighting's transect. The
              large dot is the image open on the left.
            </Row>
            <Row
              demo={
                <Tile background='#e8e4d8'>
                  <Dot color='#dc2626' size={5} />
                  <span className='mx-1'>
                    <Dot color='#dc2626' size={14} ring={3} />
                  </span>
                  <Dot color='#dc2626' size={5} />
                  <Dot color='#dc2626' size={5} />
                </Tile>
              }
              label='Later sighting transect'
            >
              Red dots are the images on the later sighting's transect. The
              large dot is the image open on the right.
            </Row>
          </Section>

          <Section title='Deciding'>
            <Row
              demo={
                <Button size='sm' variant='success' tabIndex={-1}>
                  Link herds
                </Button>
              }
              label='Same herd'
            >
              The first sighting stays the main herd. The later sighting no
              longer counts in primary counts, Jolly results or the density map.
            </Row>
            <Row
              demo={
                <Button size='sm' variant='outline-light' tabIndex={-1}>
                  Not the same herd
                </Button>
              }
              label='Different herds'
            >
              Both sightings keep counting, and this pair is not offered again.
            </Row>
          </Section>

          <Section title='Progress'>
            <Row
              demo={
                <Tile background='#4E5D6C'>
                  <Dot color={DONE_COLOR} size={10} ring={0} />
                  <span className='mx-1'>
                    <Dot color={ATTENTION_COLOR} size={10} ring={2} />
                  </span>
                  <Dot color={ATTENTION_COLOR} size={10} ring={0} />
                </Tile>
              }
              label='One dot per herd'
            >
              Green herds are decided and yellow herds still need checking. The
              white ring marks the herd you have open.
            </Row>
          </Section>

          <Section title='Working alongside others'>
            <p style={{ ...text, marginBottom: 0 }}>
              The herd you have open is <strong>yours for 10 minutes</strong>.
              Others working on the same job get different herds.{' '}
              <strong>Save & Exit</strong> frees your herd straight away so
              someone else can pick it up. Decisions are saved as you make them.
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
