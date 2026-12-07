import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useContext, useState, type ReactNode } from 'react';
import { Schema } from '../amplify/client-schema';
import { GlobalContext, UserContext } from '../Context';
import { Body, Footer, Header, Modal, Title } from '../Modal';
import { Tab, Tabs } from '../Tabs';
import type { WorkflowType } from '../workflowRegistry';
import FalseNegatives from './FalseNegatives';
import HerdLinker from './HerdLinker';
import HomographyLaunch from './HomographyLaunch';
import IndividualId from './IndividualId';
import InfoTagsLaunch from './InfoTagsLaunch';
import { LaunchLabelContext, type LaunchLabel } from './launchLabel';
import { Banner } from './launchParts';
import QCReview from './QCReview';
import SpeciesLabelling from './SpeciesLabelling';

type LaunchHandlerType = {
  execute: (
    onProgress: (msg: string) => void,
    onLaunchConfirmed: () => void,
  ) => Promise<void>;
} | null;

type LaunchTaskType = WorkflowType | 'herd-linker';

const ADMIN_ONLY_TASK_TYPES: LaunchTaskType[] = [
  'qc-review',
  'homographies',
  'individual-id',
  'herd-linker',
];

export default function LaunchAnnotationSetModal({
  show,
  project,
  annotationSet,
  onOptimisticStatus,
  adminOnly = false,
}: {
  show: boolean;
  project: Schema['Project']['type'];
  annotationSet: Schema['AnnotationSet']['type'];
  onOptimisticStatus?: (
    projectId: string,
    status: Schema['Project']['type']['status'],
  ) => void;
  adminOnly?: boolean;
}) {
  const initialTaskType: LaunchTaskType = adminOnly
    ? ADMIN_ONLY_TASK_TYPES[0]
    : 'species-labelling';
  const [taskType, setTaskType] = useState<LaunchTaskType>(initialTaskType);
  const [launching, setLaunching] = useState(false);
  const [progressMessage, setProgressMessage] = useState<string>('');
  const [launchError, setLaunchError] = useState<string>('');
  const [launchDisabled, setLaunchDisabled] = useState<boolean>(false);
  const [launchLabel, setLaunchLabel] = useState<LaunchLabel>(null);
  const [speciesLaunchHandler, setSpeciesLaunchHandler] =
    useState<LaunchHandlerType>(null);
  const [falseNegativesLaunchHandler, setFalseNegativesLaunchHandler] =
    useState<LaunchHandlerType>(null);
  const [qcLaunchHandler, setQCLaunchHandler] =
    useState<LaunchHandlerType>(null);
  const [infoTagsLaunchHandler, setInfoTagsLaunchHandler] =
    useState<LaunchHandlerType>(null);
  const [homographyLaunchHandler, setHomographyLaunchHandler] =
    useState<LaunchHandlerType>(null);
  const [individualIdLaunchHandler, setIndividualIdLaunchHandler] =
    useState<LaunchHandlerType>(null);
  const [herdLinkerLaunchHandler, setHerdLinkerLaunchHandler] =
    useState<LaunchHandlerType>(null);

  const { showModal, client } = useContext(GlobalContext)! as any;
  // Herd Linker is limited to sysadmins while it is being tested.
  const { cognitoGroups } = useContext(UserContext)!;
  const canLinkHerds = cognitoGroups.includes('sysadmin');

  function onClose() {
    setTaskType(initialTaskType);
    setProgressMessage('');
    setLaunchError('');
    showModal(null);
  }

  async function handleSubmit() {
    const originalStatus = project.status ?? 'active';
    setLaunching(true);
    setLaunchError('');

    // Block repeat team launches while the request is pending.
    if (!adminOnly) onOptimisticStatus?.(project.id, 'launching');

    try {
      switch (taskType) {
        case 'species-labelling':
          if (speciesLaunchHandler) {
            setProgressMessage('Initializing launch...');
            await speciesLaunchHandler.execute(setProgressMessage, () => {});
          }
          break;
        case 'false-negatives':
          if (falseNegativesLaunchHandler) {
            setProgressMessage('Initializing launch...');
            await falseNegativesLaunchHandler.execute(
              setProgressMessage,
              () => {},
            );
          }
          break;
        case 'qc-review':
          if (qcLaunchHandler) {
            setProgressMessage('Initializing launch...');
            await qcLaunchHandler.execute(setProgressMessage, () => {});
          }
          break;
        case 'info-tags':
          if (infoTagsLaunchHandler) {
            setProgressMessage('Initializing launch...');
            await infoTagsLaunchHandler.execute(setProgressMessage, () => {});
          }
          break;
        case 'homographies':
          if (homographyLaunchHandler) {
            setProgressMessage('Initializing launch...');
            await homographyLaunchHandler.execute(setProgressMessage, () => {});
          }
          break;
        case 'individual-id':
          if (individualIdLaunchHandler) {
            setProgressMessage('Initializing launch...');
            await individualIdLaunchHandler.execute(
              setProgressMessage,
              () => {},
            );
          }
          break;
        case 'herd-linker':
          if (herdLinkerLaunchHandler) {
            setProgressMessage('Initializing launch...');
            await herdLinkerLaunchHandler.execute(setProgressMessage, () => {});
          }
          // Launched from the browser, so no backend resets the project status.
          if (!adminOnly) onOptimisticStatus?.(project.id, originalStatus);
          // Lets open Surveys pages pick up the new job.
          await client.mutations
            .updateProjectMemberships({ projectId: project.id })
            .catch(console.error);
          break;
      }
    } catch (error) {
      // Keep the modal open on failure: closing it silently made a failed
      // launch look like it had been accepted.
      console.error('Launch error', error);
      if (!adminOnly) onOptimisticStatus?.(project.id, originalStatus);
      setProgressMessage('');
      setLaunchError(
        error instanceof Error ? error.message : 'Failed to launch the task',
      );
      setLaunching(false);
      return;
    }
    setLaunching(false);
    onClose();
  }

  const allTabs: {
    type: LaunchTaskType;
    label: string;
    content: ReactNode;
  }[] = [
    {
      type: 'species-labelling',
      label: 'Species Labelling',
      content: (
        <SpeciesLabelling
          project={project}
          annotationSet={annotationSet}
          launching={launching}
          setLaunchDisabled={setLaunchDisabled}
          setSpeciesLaunchHandler={setSpeciesLaunchHandler as any}
        />
      ),
    },
    {
      type: 'false-negatives',
      label: 'False Negatives',
      content: (
        <FalseNegatives
          project={project}
          annotationSet={annotationSet}
          launching={launching}
          setLaunchDisabled={setLaunchDisabled}
          setFalseNegativesLaunchHandler={setFalseNegativesLaunchHandler as any}
        />
      ),
    },
    {
      type: 'qc-review',
      label: 'Review',
      content: (
        <QCReview
          project={project}
          annotationSet={annotationSet}
          launching={launching}
          setLaunchDisabled={setLaunchDisabled}
          setQCLaunchHandler={setQCLaunchHandler as any}
          hidden={adminOnly}
        />
      ),
    },
    {
      type: 'info-tags',
      label: 'Info Tags',
      content: (
        <InfoTagsLaunch
          project={project}
          annotationSet={annotationSet}
          launching={launching}
          setLaunchDisabled={setLaunchDisabled}
          setInfoTagsLaunchHandler={setInfoTagsLaunchHandler as any}
        />
      ),
    },
    {
      type: 'homographies',
      label: 'Homographies',
      content: (
        <HomographyLaunch
          project={project}
          annotationSet={annotationSet}
          launching={launching}
          setLaunchDisabled={setLaunchDisabled}
          setHomographyLaunchHandler={setHomographyLaunchHandler as any}
          hidden={adminOnly}
        />
      ),
    },
    {
      type: 'individual-id',
      label: 'ChainLinker',
      content: (
        <IndividualId
          project={project}
          annotationSet={annotationSet}
          launching={launching}
          setLaunchDisabled={setLaunchDisabled}
          setIndividualIdLaunchHandler={setIndividualIdLaunchHandler as any}
          hidden={adminOnly}
        />
      ),
    },
    ...(canLinkHerds
      ? [
          {
            type: 'herd-linker' as const,
            label: 'Herd Linker',
            content: (
              <HerdLinker
                project={project}
                annotationSet={annotationSet}
                launching={launching}
                setLaunchDisabled={setLaunchDisabled}
                setHerdLinkerLaunchHandler={setHerdLinkerLaunchHandler}
                hidden={adminOnly}
              />
            ),
          },
        ]
      : []),
  ];
  const tabs = adminOnly
    ? allTabs.filter((tab) => ADMIN_ONLY_TASK_TYPES.includes(tab.type))
    : allTabs;

  return (
    <Modal show={show} strict={true} size='lg' disabled={launching}>
      <Header>
        <Title>
          {adminOnly ? 'Launch Admin-Only Job' : 'Launch for Manual Annotation'}
        </Title>
      </Header>
      <Body>
        <form>
          <LaunchLabelContext.Provider value={setLaunchLabel}>
            {adminOnly && (
              <div className='mb-3'>
                <Banner tone='info'>
                  This job runs beside any job already on the survey. Only
                  sysadmins can see it; annotators will not.
                </Banner>
              </div>
            )}
            <Tabs
              onTabChange={(tab) => {
                if (launching) return;
                const next = tabs[tab]?.type;
                if (next) setTaskType(next);
              }}
              disableSwitching={launching}
            >
              {tabs.map((tab) => (
                <Tab key={tab.type} label={tab.label}>
                  {tab.content}
                </Tab>
              ))}
            </Tabs>
          </LaunchLabelContext.Provider>
        </form>
        <Footer>
          <Button
            variant='ghost'
            className='mr-auto'
            disabled={launching}
            onClick={onClose}
          >
            Close
          </Button>
          {launchError ? (
            <span className='max-w-md text-xs text-danger'>{launchError}</span>
          ) : (
            progressMessage && (
              <span
                role='status'
                aria-live='polite'
                className='flex items-center gap-2 text-xs text-muted-foreground'
              >
                <Spinner size='sm' />
                {progressMessage}
              </span>
            )
          )}
          <Button
            variant='primary'
            title={launchLabel?.disabledReason}
            disabled={
              launchDisabled ||
              launching ||
              !!launchLabel?.disabledReason ||
              (taskType === 'species-labelling' && !speciesLaunchHandler) ||
              (taskType === 'false-negatives' &&
                !falseNegativesLaunchHandler) ||
              (taskType === 'qc-review' && !qcLaunchHandler) ||
              (taskType === 'info-tags' && !infoTagsLaunchHandler) ||
              (taskType === 'homographies' && !homographyLaunchHandler) ||
              (taskType === 'individual-id' && !individualIdLaunchHandler) ||
              (taskType === 'herd-linker' && !herdLinkerLaunchHandler)
            }
            onClick={handleSubmit}
          >
            {launching ? 'Launching...' : (launchLabel?.text ?? 'Launch')}
          </Button>
        </Footer>
      </Body>
    </Modal>
  );
}
