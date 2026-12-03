import { useCallback } from 'react';
import type {
  AnnotationLocation,
  TaskAcknowledgement,
  TestCounterSlot,
} from './annotationTypes';
import useAckOnTimeout from './useAckOnTimeout';
import useCreateObservation from './useCreateObservation';

interface UseTaskCompletionProps {
  location: AnnotationLocation;
  visible: boolean;
  next?: () => void;
  ack?: TaskAcknowledgement;
  isTest?: boolean;
  testPresetId?: string;
  testSetId?: string;
  /** The job's label names, which test scoring links to the test's labels. */
  labelNames?: string[];
  queueId?: string;
  observationId?: string;
  observationSource?: string;
  testCounter?: TestCounterSlot;
  /** True once the caller has acknowledged an automatic skip. */
  isSkipped?: () => boolean;
}

/*
Composes observation/test recording with the delayed queue acknowledgement.
The lower-level hooks stay separate; annotation screens use this single task
completion API so their ordering and timestamp semantics remain consistent.
*/
export default function useTaskCompletion({
  location,
  visible,
  next,
  ack,
  isTest,
  testPresetId,
  testSetId,
  labelNames,
  queueId,
  observationId,
  observationSource,
  testCounter,
  isSkipped,
}: UseTaskCompletionProps) {
  const observationAck = useCreateObservation({
    location,
    ack: ack ?? (() => {}),
    isTest,
    testPresetId,
    testSetId,
    labelNames,
    queueId,
    observationId,
    observationSource,
    testCounter,
  });

  const ackUnlessSkipped = useCallback(
    (submittedAt?: number) =>
      isSkipped?.() ? undefined : observationAck(submittedAt),
    [isSkipped, observationAck],
  );
  const completion = useAckOnTimeout({
    next,
    visible,
    ack: ackUnlessSkipped,
  });
  const { onNext } = completion;
  // Edits can continue before the delayed acknowledgement.
  const submit = useCallback(() => {
    if (testCounter) testCounter.snapshot = testCounter.preview?.();
    onNext?.();
  }, [onNext, testCounter]);
  return { ...completion, onNext: onNext && submit };
}

export { WaitingOverlay } from './useAckOnTimeout';
