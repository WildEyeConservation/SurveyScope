import DataTable from '@/components/DataTable';
import { cellRows, columnsFromHeadings } from '@/components/cellColumns';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Spinner } from '@/components/ui/spinner';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import localforage from 'localforage';
import {
  Maximize2,
  Minimize2,
  Play,
  SquareArrowOutUpRight,
  Trash,
  X,
} from 'lucide-react';
import { useContext, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import AnnotationCountModal from '../AnnotationCountModal.tsx';
import AnnotationSetResults from '../AnnotationSetResults.tsx';
import ConfirmationModal from '../ConfirmationModal.tsx';
import { GlobalContext, UserContext } from '../Context.tsx';
import EditAnnotationSetModal from '../EditAnnotationSet.tsx';
import FilesUploadComponent from '../FilesUploadComponent.tsx';
import PageHeader from '../PageHeader';
import { Schema } from '../amplify/client-schema.ts';
import HerdLinkJobsProgress from '../herd-linker/HerdLinkProgress.tsx';
import { isOpenJob } from '../herd-linker/herdLinkData.ts';
import { cancelHerdLinkJob } from '../herd-linker/linkHerd.ts';
import IndividualIdProgress from '../individual-id/IndividualIdProgress.tsx';
import { deleteInfoTagDataForSet } from '../infoTags.ts';
import { hasModelField } from '../modelFields.ts';
import { touchQueue } from '../touchQueue.ts';
import {
  requestDelete,
  requestResume,
  useActiveUploadProjectId,
  useUploadUi,
} from '../upload/uploadUi.ts';
import ProjectProgress from '../user/ProjectProgress.tsx';
import { logAdminAction } from '../utils/adminActionLogger.ts';
import AddAnnotationSetModal from './AddAnnotationSetModal.tsx';
import LaunchAnnotationSetModal from './LaunchAnnotationSetModal.tsx';
import NewSurveyModal from './NewSurveyModal.tsx';
import EditSurveyModal from './editSurveyModal.tsx';

const PROJECT_SELECTION_SET = [
  'id',
  'name',
  'organizationId',
  'organization.name',
  'status',
  'updatedAt',
  'createdAt',
  'tiledLocationSetId',
  'defaultZoom',
  'annotationSets.id',
  'annotationSets.name',
  'queues.id',
  'queues.url',
  'queues.name',
  'queues.tag',
  'queues.cancelAfter',
  'queues.hidden',
  'individualIdJobs.id',
  'individualIdJobs.name',
  'individualIdJobs.status',
  'imageSets.imageCount',
] as const;

// Frontend changes can precede the master-only backend deployment.
const projectSelectionSet = (): string[] => [
  ...PROJECT_SELECTION_SET,
  ...(hasModelField('Queue', 'pretileManifestS3Key')
    ? ['queues.pretileManifestS3Key']
    : []),
  ...(hasModelField('IndividualIdJob', 'hidden')
    ? ['individualIdJobs.hidden']
    : []),
  ...(hasModelField('Project', 'herdLinkJobs')
    ? [
        'herdLinkJobs.id',
        'herdLinkJobs.status',
        'herdLinkJobs.createdAt',
        'herdLinkJobs.name',
        'herdLinkJobs.annotationSetId',
        'herdLinkJobs.categoryId',
        'herdLinkJobs.totalCandidates',
        ...(hasModelField('HerdLinkJob', 'hidden')
          ? ['herdLinkJobs.hidden']
          : []),
      ]
    : []),
];

type HerdLinkJobRow = Parameters<typeof isOpenJob>[0] & {
  hidden?: boolean | null;
};
const openHerdLinkJobs = (project: unknown): HerdLinkJobRow[] =>
  ((project as { herdLinkJobs?: HerdLinkJobRow[] }).herdLinkJobs ?? []).filter(
    isOpenJob,
  );

type SurveyJob = {
  kind: 'queue' | 'chainLinker' | 'herdLinker';
  id: string;
  name: string;
  hidden: boolean;
  preparing: boolean;
  status?: string | null;
};

function surveyJobs(project: Schema['Project']['type']): SurveyJob[] {
  type QueueRow = {
    id: string;
    name?: string | null;
    tag?: string | null;
    hidden?: boolean | null;
    pretileManifestS3Key?: string | null;
  };
  type ChainLinkerRow = {
    id: string;
    name?: string | null;
    status?: string | null;
    hidden?: boolean | null;
  };
  const queues = (project.queues as QueueRow[]).map((queue): SurveyJob => ({
    kind: 'queue',
    id: queue.id,
    name: queue.name || queue.tag || 'Job',
    hidden: !!queue.hidden,
    preparing: !!queue.pretileManifestS3Key,
  }));
  const chainLinkers = (
    ((project as { individualIdJobs?: ChainLinkerRow[] }).individualIdJobs ??
      []) as ChainLinkerRow[]
  )
    .filter((job) => job.status === 'active' || job.status === 'launching')
    .map((job): SurveyJob => ({
      kind: 'chainLinker',
      id: job.id,
      name: job.name || 'ChainLinker',
      hidden: !!job.hidden,
      preparing: false,
      status: job.status,
    }));
  const herdLinkers = openHerdLinkJobs(project).map((job): SurveyJob => ({
    kind: 'herdLinker',
    id: job.id,
    name: job.name || 'Herd Linker',
    hidden: !!job.hidden,
    preparing: false,
    status: job.status,
  }));
  return [...queues, ...chainLinkers, ...herdLinkers];
}

const projectQueryKey = (id: string) =>
  ['surveys-project-details', id] as const;

const fileStoreUploaded = localforage.createInstance({
  name: 'fileStoreUploaded',
  storeName: 'filesUploaded',
});

const STORAGE_KEYS = {
  ORGANIZATION_FILTER: 'surveysOrganizationFilter',
  SORT_BY: 'surveysSortBy',
  COMPACT_MODE: 'surveysCompactMode',
  SEARCH: 'surveysSearch',
};

export default function Surveys() {
  const { client, showModal, modalToShow } = useContext(GlobalContext)!;
  const {
    myMembershipHook: myProjectsHook,
    isOrganizationAdmin,
    user,
    cognitoGroups,
  } = useContext(UserContext)!;
  const isSysadmin = cognitoGroups.includes('sysadmin');
  const canAdminLaunch =
    isSysadmin &&
    hasModelField('IndividualIdJob', 'hidden') &&
    hasModelField('Queue', 'pretileManifestS3Key');
  const activeUploadProjectId = useActiveUploadProjectId();
  const { deletingProjectId, resumingProjectId } = useUploadUi();
  const uploadActive = activeUploadProjectId !== null;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState(0);
  const [selectedProject, setSelectedProject] = useState<
    Schema['Project']['type'] | null
  >(null);
  const [fromStaleUpload, setFromStaleUpload] = useState(false);
  const [selectedAnnotationSet, setSelectedAnnotationSet] = useState<
    Schema['AnnotationSet']['type'] | null
  >(null);
  const [selectedJob, setSelectedJob] = useState<SurveyJob | null>(null);
  const [adminLaunch, setAdminLaunch] = useState(false);

  // Initialize search from localStorage or use default
  const getInitialSearch = () => {
    if (typeof window !== 'undefined') {
      const stored = localStorage.getItem(STORAGE_KEYS.SEARCH);
      if (stored !== null) {
        return stored;
      }
    }
    return '';
  };

  const [search, setSearch] = useState(getInitialSearch);
  const [hasUploadedFiles, setHasUploadedFiles] = useState<{
    [projectId: string]: boolean;
  }>({});
  const [scanningProjects, setScanningProjects] = useState<Set<string>>(
    new Set(),
  );

  // Initialize sortBy from localStorage or use default
  const getInitialSortBy = () => {
    if (typeof window !== 'undefined') {
      const stored = localStorage.getItem(STORAGE_KEYS.SORT_BY);
      if (stored) {
        return stored;
      }
    }
    return 'createdAt';
  };

  // Initialize organizationFilter from localStorage or use default
  const getInitialOrganizationFilter = () => {
    if (typeof window !== 'undefined') {
      const stored = localStorage.getItem(STORAGE_KEYS.ORGANIZATION_FILTER);
      if (stored !== null) {
        return stored;
      }
    }
    return '';
  };

  const [sortBy, setSortBy] = useState(getInitialSortBy);
  const [organizationFilter, setOrganizationFilter] = useState(
    getInitialOrganizationFilter,
  );

  // Initialize compactMode from localStorage or use default
  const getInitialCompactMode = () => {
    if (typeof window !== 'undefined') {
      const stored = localStorage.getItem(STORAGE_KEYS.COMPACT_MODE);
      if (stored !== null) {
        return stored === 'true';
      }
    }
    return false;
  };

  const [compactMode, setCompactMode] = useState(getInitialCompactMode);
  const getIsMobile = () =>
    typeof window !== 'undefined' ? window.innerWidth < 1024 : false;

  const [isMobile, setIsMobile] = useState(getIsMobile);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleResize = () => {
      setIsMobile(getIsMobile());
    };

    handleResize();

    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
    };
  }, []);

  // Persist sortBy to localStorage
  useEffect(() => {
    if (typeof window !== 'undefined') {
      localStorage.setItem(STORAGE_KEYS.SORT_BY, sortBy);
    }
  }, [sortBy]);

  // Persist organizationFilter to localStorage
  useEffect(() => {
    if (typeof window !== 'undefined') {
      localStorage.setItem(
        STORAGE_KEYS.ORGANIZATION_FILTER,
        organizationFilter,
      );
    }
  }, [organizationFilter]);

  // Persist compactMode to localStorage
  useEffect(() => {
    if (typeof window !== 'undefined') {
      localStorage.setItem(STORAGE_KEYS.COMPACT_MODE, String(compactMode));
    }
  }, [compactMode]);

  // Persist search to localStorage
  useEffect(() => {
    if (typeof window !== 'undefined') {
      localStorage.setItem(STORAGE_KEYS.SEARCH, search);
    }
  }, [search]);

  const adminProjectIds = useMemo(
    () =>
      myProjectsHook.data
        ?.filter((project) => project.isAdmin)
        .map((project) => project.projectId) ?? [],
    [myProjectsHook.data],
  );

  // Membership records are updated by backend Lambdas (updateProjectMemberships)
  // whenever server-side project state changes (status, queues, etc.). When those
  // change, invalidate cached project details so the UI picks up the fresh state —
  // matching the original "refetch on every membership tick" behaviour.
  const membershipSignature = useMemo(
    () =>
      myProjectsHook.data
        ?.map((m) => `${m.projectId}:${m.updatedAt}`)
        .sort()
        .join('|') ?? '',
    [myProjectsHook.data],
  );
  useEffect(() => {
    if (!membershipSignature) return;
    queryClient.invalidateQueries({ queryKey: ['surveys-project-details'] });
  }, [membershipSignature, queryClient]);

  const projectQueries = useQueries({
    queries: adminProjectIds.map((id) => ({
      queryKey: projectQueryKey(id),
      queryFn: async () => {
        const { data } = await client.models.Project.get(
          { id },
          { selectionSet: projectSelectionSet() },
        );
        return data;
      },
      // Poll every 60s while a project is uploading so other viewers see the uploader's heartbeat
      refetchInterval: (query: {
        state: { data?: Schema['Project']['type'] | null };
      }) => (query.state.data?.status === 'uploading' ? 60000 : false),
    })),
  });

  const projects = useMemo(
    () =>
      projectQueries
        .map((q) => q.data)
        .filter((p): p is Schema['Project']['type'] => p != null),
    [projectQueries],
  );

  // Projects with an in-flight Individual ID job (status 'active' or
  // 'launching'). Used to lock the survey down like any other active job.
  // Derived from the project's own selection set (individualIdJobs) — no
  // per-project query needed.
  const projectsWithIndividualIdJob = useMemo(
    () =>
      new Set(
        projects
          .filter((p) =>
            ((p as any).individualIdJobs ?? []).some(
              (j: { status?: string | null }) =>
                j.status === 'active' || j.status === 'launching',
            ),
          )
          .map((p) => p.id),
      ),
    [projects],
  );

  const projectsWithHerdLinkJob = useMemo(
    () =>
      new Set(
        projects.filter((p) => openHerdLinkJobs(p).length > 0).map((p) => p.id),
      ),
    [projects],
  );

  const organizationOptions = useMemo(
    () =>
      Array.from(
        new Map(
          projects.map((project) => [
            project.organizationId,
            project.organization.name,
          ]),
        ).entries(),
      ).map(([id, name]) => ({ id, name })),
    [projects],
  );

  // Helper to optimistically update a single project in the React Query cache.
  const updateProjectInCache = (
    projectId: string,
    updater: (
      prev: Schema['Project']['type'] | undefined,
    ) => Schema['Project']['type'] | undefined,
  ) => {
    queryClient.setQueryData(projectQueryKey(projectId), updater);
  };

  const refreshProject = (projectId: string) =>
    queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId) });

  const projectIdsKey = projects
    .map((p) => p.id)
    .sort()
    .join(',');
  useEffect(() => {
    if (!projectIdsKey) return;
    let cancelled = false;
    (async () => {
      const ids = projectIdsKey.split(',');
      const entries = await Promise.all(
        ids.map(async (id) => {
          const uploaded = Boolean(await fileStoreUploaded.getItem(id));
          return [id, uploaded] as const;
        }),
      );
      if (cancelled) return;
      setHasUploadedFiles(Object.fromEntries(entries));
    })();
    return () => {
      cancelled = true;
    };
  }, [projectIdsKey]);

  async function deleteProject(projectId: string) {
    const project = projects.find((p) => p.id === projectId);
    const projectName = project?.name || 'Unknown';

    updateProjectInCache(projectId, (prev) =>
      prev ? { ...prev, status: 'deleting' } : prev,
    );

    await client.models.Project.update({
      id: projectId,
      status: 'deleting',
    });

    await logAdminAction(
      client,
      user.userId,
      `Deleted project "${projectName}" (ID: ${projectId})`,
      projectId,
      project?.organizationId || '',
    );

    client.mutations
      .deleteProjectInFull({ projectId: projectId }, { retry: false })
      .catch(() => {});
  }

  async function deleteAnnotationSet(
    projectId: string,
    annotationSetId: string,
  ) {
    const project = projects.find((p) => p.id === projectId);
    const annotationSet = project?.annotationSets.find(
      (set: { id: string }) => set.id === annotationSetId,
    );
    const annotationSetName = annotationSet?.name || 'Unknown';
    const projectName = project?.name || 'Unknown';

    // Info tags and their annotation links hang off the set and are not
    // cascaded by the delete, so clear them before the set itself goes. If they
    // cannot be cleared, keep the set rather than orphaning them.
    try {
      await deleteInfoTagDataForSet(client, annotationSetId);
    } catch (error) {
      console.error('Failed to delete info tags for annotation set', error);
      alert(
        `Could not delete "${annotationSetName}": its informational tags could not be removed. Please try again.`,
      );
      return;
    }

    await client.models.AnnotationSet.delete({ id: annotationSetId });

    await logAdminAction(
      client,
      user.userId,
      `Deleted annotation set "${annotationSetName}" from project "${projectName}"`,
      projectId,
      project?.organizationId || '',
    );

    updateProjectInCache(projectId, (prev) =>
      prev
        ? {
            ...prev,
            annotationSets: prev.annotationSets.filter(
              (set: { id: string }) => set.id !== annotationSetId,
            ),
          }
        : prev,
    );
  }

  async function handleKeepJob(projectId: string, queueIds: string[]) {
    const kept = await Promise.all(
      queueIds.map((id) => touchQueue(client, id, true)),
    );
    if (kept.includes(false)) {
      alert('Failed to keep the job. Please try again.');
      return;
    }
    updateProjectInCache(projectId, (prev) =>
      prev
        ? {
            ...prev,
            queues: prev.queues.map((queue: { id: string }) =>
              queueIds.includes(queue.id)
                ? { ...queue, cancelAfter: null }
                : queue,
            ),
          }
        : prev,
    );
  }

  function renderKeepJob(
    project: Schema['Project']['type'],
    queueId: string,
    disabled: boolean,
    size?: 'sm',
  ) {
    const cancelAfter = (
      project.queues as { id: string; cancelAfter?: string | null }[]
    ).find((queue) => queue.id === queueId)?.cancelAfter;
    if (!cancelAfter) return null;
    return (
      <Button
        size={size}
        variant='primary'
        disabled={disabled}
        title={`Inactive for over 60 days. Cancels on ${new Date(cancelAfter).toLocaleDateString()} unless kept.`}
        onClick={() => handleKeepJob(project.id, [queueId])}
        style={{ whiteSpace: 'nowrap' }}
      >
        Keep job
      </Button>
    );
  }

  async function handleCancelJob() {
    const project = selectedProject!;
    const job = selectedJob;
    if (!job) return;
    const previousStatus = project.status;
    const restoreStatus = () =>
      updateProjectInCache(project.id, (prev) =>
        prev ? { ...prev, status: previousStatus } : prev,
      );
    const jobLabel = job.hidden
      ? `admin-only job "${job.name}"`
      : `"${job.name}"`;
    updateProjectInCache(project.id, (prev) =>
      prev ? { ...prev, status: 'updating' } : prev,
    );

    try {
      if (job.kind === 'herdLinker') {
        if (job.status !== 'active') {
          restoreStatus();
          alert(
            'A herd is being launched or linked right now. Try again once that has finished.',
          );
          return;
        }
        const result = await cancelHerdLinkJob(
          client,
          job.id,
          user.userId,
          project.organizationId,
        );
        if (result.cancelled) {
          await logAdminAction(
            client,
            user.userId,
            `Cancelled Herd Linker job ${jobLabel} for project "${project.name}"`,
            project.id,
            project.organizationId,
          );
        }
        if (result.stillLinking > 0) {
          restoreStatus();
          alert(
            'A herd is being launched or linked right now. Try again once that has finished.',
          );
        }
        return;
      }

      if (job.kind === 'chainLinker') {
        // Mutation may be missing from generated types until deployed.
        const cancelJob = (
          client.mutations as unknown as Record<string, unknown>
        ).cancelIndividualIdJob;
        if (typeof cancelJob === 'function') {
          const { errors } = await (
            cancelJob as (args: { jobId: string }) => Promise<{
              errors?: { message?: string }[];
            }>
          )({ jobId: job.id });
          if (errors?.length) {
            restoreStatus();
            alert(errors.map((e) => e.message).join('; '));
            return;
          }
        } else {
          await (client.models as any).IndividualIdJob.update({
            id: job.id,
            status: 'cancelled',
          });
        }
        await logAdminAction(
          client,
          user.userId,
          `Cancelled ChainLinker job ${jobLabel} for project "${project.name}"`,
          project.id,
          project.organizationId,
        );
        return;
      }

      const queue = (
        project.queues as { id: string; url?: string | null }[]
      ).find((q) => q.id === job.id);
      if (!queue?.url) {
        restoreStatus();
        alert('An unknown error occurred. Please try again later.');
        return;
      }

      await client.mutations.deleteQueueMutation({ queueId: job.id });
      await logAdminAction(
        client,
        user.userId,
        `Cancelled queue job ${jobLabel} for project "${project.name}"`,
        project.id,
        project.organizationId,
      );
    } catch (error) {
      restoreStatus();
      alert('An unknown error occurred. Please try again later.');
      console.error(error);
    } finally {
      await client.mutations.updateProjectMemberships({
        projectId: project.id,
      });
    }
  }

  const filteredProjects = projects.filter((project) => {
    const searchLower = search.toLowerCase();
    const matchesStatus =
      project.status !== 'deleted' && project.status !== 'hidden';
    const matchesOrganization =
      !organizationFilter || project.organizationId === organizationFilter;
    const matchesAnnotationSet = project.annotationSets.some(
      (set: { name: string }) => set.name.toLowerCase().includes(searchLower),
    );
    const matchesSearch =
      searchLower === '' ||
      project.name.toLowerCase().includes(searchLower) ||
      project.organization.name.toLowerCase().includes(searchLower) ||
      matchesAnnotationSet;

    return matchesStatus && matchesOrganization && matchesSearch;
  });

  const sortedProjects = [...filteredProjects].sort((a, b) => {
    if (sortBy === 'createdAt') {
      return (
        new Date(b.createdAt ?? '').getTime() -
        new Date(a.createdAt ?? '').getTime()
      );
    }
    if (sortBy === 'createdAt-reverse') {
      return (
        new Date(a.createdAt ?? '').getTime() -
        new Date(b.createdAt ?? '').getTime()
      );
    }
    if (sortBy === 'name') {
      return a.name.localeCompare(b.name);
    }
    if (sortBy === 'name-reverse') {
      return b.name.localeCompare(a.name);
    }
    if (sortBy === 'activeJobs') {
      const hasJobA =
        a.queues.length > 0 ||
        projectsWithIndividualIdJob.has(a.id) ||
        projectsWithHerdLinkJob.has(a.id);
      const hasJobB =
        b.queues.length > 0 ||
        projectsWithIndividualIdJob.has(b.id) ||
        projectsWithHerdLinkJob.has(b.id);
      if (hasJobA !== hasJobB) return hasJobA ? -1 : 1;
      return (
        new Date(b.createdAt ?? '').getTime() -
        new Date(a.createdAt ?? '').getTime()
      );
    }
    return 0;
  });

  function renderAnnotationSetActions(
    project: Schema['Project']['type'],
    annotationSet: Schema['AnnotationSet']['type'],
    disabled: boolean,
    hasJobs: boolean,
    options: { wrap?: boolean; size?: 'sm' } = {},
  ) {
    // Mobile view should never be compact, so ignore compactMode when isMobile is true
    const effectiveCompactMode = isMobile ? false : compactMode;
    const { wrap = false, size = effectiveCompactMode ? 'sm' : undefined } =
      options;
    const gapClass = effectiveCompactMode ? 'gap-1' : 'gap-2';

    return (
      <div
        className={`flex ${wrap ? 'w-full flex-wrap' : 'flex-wrap'} ${gapClass}`}
      >
        <Button
          size={size}
          variant='primary'
          onClick={() => {
            setSelectedProject(project);
            setSelectedAnnotationSet(annotationSet);
            showModal('annotationCount');
          }}
          disabled={disabled}
        >
          Details
        </Button>
        <Button
          size={size}
          variant='primary'
          onClick={() => {
            setSelectedProject(project);
            setSelectedAnnotationSet(annotationSet);
            setAdminLaunch(false);
            showModal('launchAnnotationSet');
          }}
          disabled={disabled}
        >
          Launch
        </Button>
        <Button
          size={size}
          variant='primary'
          onClick={() => {
            setSelectedProject(project);
            setSelectedAnnotationSet(annotationSet);
            showModal('editAnnotationSet');
          }}
          disabled={disabled || hasJobs}
        >
          Edit
        </Button>
        <Button
          size={size}
          variant='primary'
          onClick={() => {
            setSelectedProject(project);
            setSelectedAnnotationSet({
              id: annotationSet.id,
              name: annotationSet.name,
            } as Schema['AnnotationSet']['type']);
            showModal('annotationSetResults');
          }}
          disabled={disabled}
        >
          Results
        </Button>
        <Button
          size={size}
          variant='danger'
          onClick={() => {
            setSelectedProject(project);
            setSelectedAnnotationSet(annotationSet);
            showModal('deleteAnnotationSet');
          }}
          disabled={disabled || hasJobs}
        >
          <Trash />
        </Button>
      </div>
    );
  }

  function renderAnnotationSets(
    project: Schema['Project']['type'],
    disabled: boolean,
    hasJobs: boolean,
    hasTeamJob: boolean,
    options: { wrap?: boolean; size?: 'sm' } = {},
  ) {
    // Mobile view should never be compact, so ignore compactMode when isMobile is true
    const effectiveCompactMode = isMobile ? false : compactMode;
    const { wrap = false, size = effectiveCompactMode ? 'sm' : undefined } =
      options;
    const sortedAnnotationSets = [...project.annotationSets].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    const gapClass = effectiveCompactMode ? 'gap-1' : 'gap-2';
    const borderClass = effectiveCompactMode ? 'pt-1' : 'pt-2';

    return (
      <div className={`flex flex-col ${gapClass} grow`}>
        {isMobile && sortedAnnotationSets.length === 0 && (
          <Badge
            variant='secondary'
            style={{ width: 'fit-content', fontSize: '12px' }}
          >
            None
          </Badge>
        )}
        {sortedAnnotationSets.map((annotationSet, i) => (
          <div
            className={`flex flex-col ${gapClass} ${
              i === 0 ? '' : `border-t border-light ${borderClass}`
            }`}
            key={annotationSet.id}
          >
            <div
              className={`flex items-center justify-between ${gapClass} flex-wrap`}
            >
              <div style={{ fontSize: '16px' }}>{annotationSet.name}</div>
              <div className={`flex flex-wrap ${gapClass}`}>
                {!hasTeamJob &&
                  renderAnnotationSetActions(
                    project,
                    annotationSet,
                    disabled,
                    hasJobs,
                    { wrap, size },
                  )}
                {canAdminLaunch && (
                  <Button
                    size={size}
                    variant='info'
                    title='Launch a job only sysadmins can see, beside any running job'
                    onClick={() => {
                      setSelectedProject(project);
                      setSelectedAnnotationSet(annotationSet);
                      setAdminLaunch(true);
                      showModal('launchAnnotationSet');
                    }}
                    disabled={disabled}
                  >
                    Admin Launch
                  </Button>
                )}
              </div>
            </div>
          </div>
        ))}
      </div>
    );
  }

  function renderProjectActions(
    project: Schema['Project']['type'],
    disabled: boolean,
    hasJobs: boolean,
    showResumeButton: boolean,
    showPauseButton: boolean,
    isStale: boolean,
    options: { wrap?: boolean; size?: 'sm' } = {},
  ) {
    // Mobile view should never be compact, so ignore compactMode when isMobile is true
    const effectiveCompactMode = isMobile ? false : compactMode;
    const { wrap = false, size = effectiveCompactMode ? 'sm' : undefined } =
      options;
    const gapClass = effectiveCompactMode ? 'gap-1' : 'gap-2';
    const containerClass = wrap
      ? `flex flex-wrap ${gapClass} w-full`
      : `flex ${gapClass} flex-wrap`;

    return (
      <div className={containerClass}>
        {project.status !== 'uploading' ? (
          <>
            <Button
              size={size}
              variant='primary'
              onClick={() => {
                setSelectedProject(project);
                showModal('editSurvey');
              }}
              disabled={
                process.env.NODE_ENV !== 'development' && (disabled || hasJobs)
              }
            >
              Edit
            </Button>
            <Button
              size={size}
              variant='primary'
              onClick={() => {
                setSelectedProject(project);
                showModal('addFiles');
              }}
              disabled={
                process.env.NODE_ENV !== 'development' && (disabled || hasJobs)
              }
            >
              Add files
            </Button>
            <Button
              size={size}
              variant='primary'
              onClick={() => {
                setSelectedProject(project);
                showModal('addAnnotationSet');
              }}
              disabled={disabled || hasJobs}
            >
              Add Annotation Set
            </Button>
            <Button
              size={size}
              variant='danger'
              onClick={() => {
                setSelectedProject(project);
                showModal('deleteSurvey');
              }}
              disabled={disabled || hasJobs}
            >
              <Trash />
            </Button>
          </>
        ) : (
          <>
            {!showPauseButton && (showResumeButton || isStale) && (
              <Button
                size={size}
                variant='info'
                disabled={resumingProjectId !== null}
                onClick={() => {
                  if (showResumeButton) {
                    requestResume({ id: project.id, name: project.name });
                    return;
                  }

                  setFromStaleUpload(true);
                  setSelectedProject(project);
                  showModal('addFiles');
                }}
              >
                {resumingProjectId === project.id ? (
                  <Spinner animation='border' size='sm' />
                ) : (
                  <Play />
                )}
              </Button>
            )}
            {isStale && (
              <Button
                size={size}
                variant='danger'
                disabled={
                  deletingProjectId === project.id ||
                  resumingProjectId === project.id
                }
                onClick={() => {
                  requestDelete({ id: project.id, name: project.name });
                }}
              >
                <Trash />
              </Button>
            )}
          </>
        )}
      </div>
    );
  }

  function isJobShown(project: Schema['Project']['type'], job: SurveyJob) {
    if (job.hidden) return isSysadmin;
    return job.kind === 'queue'
      ? project.status !== 'launching'
      : project.status === 'active';
  }

  function renderJobs(
    project: Schema['Project']['type'],
    jobs: SurveyJob[],
    disabled: boolean,
    card: boolean,
  ) {
    const size = card || compactMode ? 'sm' : undefined;
    const gapClass = !card && compactMode ? 'gap-1' : 'gap-2';
    const shown = jobs.filter((job) => isJobShown(project, job));
    const hiddenFromViewer =
      !isSysadmin &&
      jobs.some((job) => job.hidden) &&
      !jobs.some((job) => !job.hidden);
    if (shown.length === 0 && !hiddenFromViewer) return null;

    const actions = (job: SurveyJob, actionsDisabled: boolean) => (
      <div className={`flex ${gapClass} flex-wrap justify-end`}>
        <Button
          size={size}
          className='flex items-center justify-center'
          disabled={actionsDisabled}
          variant='primary'
          onClick={() => navigate(`/jobs`)}
        >
          <SquareArrowOutUpRight />
        </Button>
        <Button
          size={size}
          className='flex items-center justify-center'
          disabled={actionsDisabled}
          variant='danger'
          onClick={() => {
            setSelectedProject(project);
            setSelectedJob(job);
            showModal('deleteJob');
          }}
        >
          <X />
        </Button>
      </div>
    );
    const badge = (job: SurveyJob) =>
      job.hidden ? (
        <Badge
          variant='secondary'
          style={{ width: 'fit-content', fontSize: card ? '12px' : '14px' }}
        >
          Admin only
        </Badge>
      ) : null;
    const rowClass = `flex flex-row items-center ${gapClass} w-full`;

    return (
      <div
        className={`flex w-full flex-col ${gapClass} ${
          card && isMobile ? 'border-t border-light pt-4' : ''
        }`}
        style={card ? undefined : { maxWidth: '500px' }}
      >
        {hiddenFromViewer && (
          <i style={{ fontSize: '14px' }}>
            An admin job is running on this survey.
          </i>
        )}
        {shown.map((job) => {
          if (job.kind === 'herdLinker') {
            return (
              <HerdLinkJobsProgress
                key={job.id}
                projectId={project.id}
                jobId={job.id}
                badge={badge(job)}
                className={rowClass}
                onIdle={() => refreshProject(project.id)}
                actions={actions(job, false)}
              />
            );
          }
          if (job.kind === 'chainLinker') {
            return (
              <div key={job.id} className={rowClass}>
                <div className='flex grow flex-col gap-1'>
                  {badge(job)}
                  <IndividualIdProgress projectId={project.id} jobId={job.id} />
                </div>
                {actions(job, false)}
              </div>
            );
          }
          const scanning = scanningProjects.has(job.id);
          return (
            <div key={job.id} className={rowClass}>
              <div className='flex grow flex-col gap-1'>
                {badge(job)}
                {job.preparing ? (
                  <div className='flex items-center gap-2'>
                    <Spinner animation='border' size='sm' />
                    <span>Preparing images...</span>
                  </div>
                ) : (
                  <ProjectProgress
                    projectId={project.id}
                    queueId={job.id}
                    onScanningChange={(isScanning) => {
                      setScanningProjects((prev) => {
                        const next = new Set(prev);
                        isScanning ? next.add(job.id) : next.delete(job.id);
                        return next;
                      });
                    }}
                  />
                )}
              </div>
              {renderKeepJob(project, job.id, disabled, size) ??
                actions(job, disabled || scanning)}
            </div>
          );
        })}
      </div>
    );
  }

  const tableData = sortedProjects.map((project) => {
    const disabled =
      project.status === 'uploading' ||
      project.status?.includes('processing') ||
      project.status === 'launching' ||
      project.status === 'updating' ||
      project.status === 'deleting';

    const jobs = surveyJobs(project);
    // Hidden jobs lock survey edits while allowing team launches.
    const hasJobs = jobs.length > 0;
    const hasTeamJob = jobs.some((job) => !job.hidden);

    const showResumeButton =
      !uploadActive &&
      project.status === 'uploading' &&
      hasUploadedFiles[project.id];

    const showPauseButton =
      activeUploadProjectId === project.id && project.status === 'uploading';

    const isStale =
      project.status === 'uploading' &&
      new Date(project.updatedAt ?? '').getTime() < Date.now() - 1000 * 60 * 5;

    const gapClass = compactMode ? 'gap-1' : 'gap-2';
    const columnGapClass = compactMode ? 'gap-1' : 'gap-4';
    const badgeFontSize = compactMode ? '11px' : '14px';

    return {
      id: project.id,
      rowData: [
        <div
          className={`flex items-start justify-between lg:items-center ${gapClass} flex-wrap`}
        >
          <div className={`flex flex-col ${compactMode ? 'gap-0' : 'gap-1'}`}>
            {compactMode ? (
              <h6 className={`mb-0 ${isMobile ? 'font-semibold' : ''}`}>
                {project.name}
              </h6>
            ) : (
              <h5 className={`mb-0 ${isMobile ? 'font-semibold' : ''}`}>
                {project.name}
              </h5>
            )}
            {!compactMode && (
              <div className='flex flex-col'>
                <i style={{ fontSize: '14px' }}>{project.organization.name}</i>
                {project.status !== 'uploading' && (
                  <i style={{ fontSize: '14px' }}>
                    Images: {project.imageSets?.[0]?.imageCount || 0}
                  </i>
                )}
              </div>
            )}
            {project.status !== 'active' && (
              <Badge
                style={{ fontSize: badgeFontSize, width: 'fit-content' }}
                variant='info'
              >
                {project.status === 'launching'
                  ? 'Launching - please wait'
                  : project.status?.includes('processing')
                    ? 'Processing'
                    : project.status?.replace(/\b\w/g, (char) =>
                        char.toUpperCase(),
                      )}
              </Badge>
            )}
          </div>
          {renderProjectActions(
            project,
            disabled,
            hasJobs,
            showResumeButton,
            showPauseButton,
            isStale,
          )}
        </div>,
        <div className={`flex flex-col md:flex-row ${columnGapClass}`}>
          {renderAnnotationSets(project, disabled, hasJobs, hasTeamJob)}
          {renderJobs(project, jobs, disabled, false)}
        </div>,
      ],
    };
  });

  const renderProjectCard = (project: Schema['Project']['type']) => {
    const disabled =
      project.status === 'uploading' ||
      project.status?.includes('processing') ||
      project.status === 'launching' ||
      project.status === 'updating' ||
      project.status === 'deleting';

    const jobs = surveyJobs(project);
    const hasJobs = jobs.length > 0;
    const hasTeamJob = jobs.some((job) => !job.hidden);

    const showResumeButton =
      !uploadActive &&
      project.status === 'uploading' &&
      hasUploadedFiles[project.id];

    const showPauseButton =
      activeUploadProjectId === project.id && project.status === 'uploading';

    const isStale =
      project.status === 'uploading' &&
      new Date(project.updatedAt ?? '').getTime() < Date.now() - 1000 * 60 * 5;

    return (
      <Card
        key={project.id}
        className='shadow-sm'
        style={{ backgroundColor: '#6F7B89', color: '#fff', border: 'none' }}
      >
        <CardContent className='flex flex-col gap-4'>
          <div className='flex flex-col gap-2'>
            <div className='flex flex-wrap items-start justify-between gap-2 lg:items-center'>
              <div className='flex flex-col gap-1'>
                <h5 className={`mb-0 ${isMobile ? 'font-semibold' : ''}`}>
                  {project.name}
                </h5>
                <div
                  className='text-muted-foreground'
                  style={{ fontSize: '14px' }}
                >
                  {project.organization.name}
                </div>
                {project.status !== 'uploading' && (
                  <div
                    className='text-muted-foreground'
                    style={{ fontSize: '14px' }}
                  >
                    Images: {project.imageSets?.[0]?.imageCount || 0}
                  </div>
                )}
                {project.status !== 'active' && (
                  <Badge
                    style={{ fontSize: '14px', width: 'fit-content' }}
                    variant='info'
                  >
                    {project.status === 'launching'
                      ? 'Launching - please wait'
                      : project.status?.includes('processing')
                        ? 'Processing'
                        : project.status?.replace(/\b\w/g, (char) =>
                            char.toUpperCase(),
                          )}
                  </Badge>
                )}
              </div>
              {renderProjectActions(
                project,
                disabled,
                hasJobs,
                showResumeButton,
                showPauseButton,
                isStale,
                { wrap: true, size: 'sm' },
              )}
            </div>
            {renderJobs(project, jobs, disabled, true)}
          </div>
          <div
            className={`flex flex-col gap-2 ${
              isMobile ? 'border-t border-light pt-4' : ''
            }`}
          >
            <div className='font-semibold'>Annotation Sets</div>
            {renderAnnotationSets(project, disabled, hasJobs, hasTeamJob, {
              wrap: true,
              size: 'sm',
            })}
          </div>
        </CardContent>
      </Card>
    );
  };

  const emptyMessage = 'You are not an admin of any surveys.';

  if (projects.length === 0 && !isOrganizationAdmin) {
    return <div>You are not authorized to access this page.</div>;
  }

  return (
    <>
      <div
        style={{
          width: '100%',
          maxWidth: '1555px',
          marginTop: '16px',
          paddingBottom: '16px',
          alignSelf: 'flex-start',
        }}
      >
        <Card>
          <PageHeader title='Your Surveys'>
            <Input
              className='w-full'
              type='text'
              style={{
                minWidth: 0,
                width: '100%',
                maxWidth: isMobile ? '100%' : '250px',
              }}
              placeholder='Search'
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <NativeSelect
              className='w-full'
              value={organizationFilter}
              onChange={(e) => setOrganizationFilter(e.target.value)}
              style={{
                minWidth: 0,
                width: '100%',
                maxWidth: isMobile ? '100%' : '250px',
              }}
            >
              <option value=''>All organisations</option>
              {organizationOptions.map((org) => (
                <option key={org.id} value={org.id}>
                  {org.name}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect
              className='w-full'
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
              style={{
                minWidth: 0,
                width: '100%',
                maxWidth: isMobile ? '100%' : '250px',
              }}
            >
              <option value='createdAt'>Created (newest first)</option>
              <option value='createdAt-reverse'>Created (oldest first)</option>
              <option value='name'>Name (A-Z)</option>
              <option value='name-reverse'>Name (Z-A)</option>
              <option value='activeJobs'>Active jobs first</option>
            </NativeSelect>
            {!isMobile && (
              <Button
                variant='info'
                size='icon'
                onClick={() => setCompactMode(!compactMode)}
                title={compactMode ? 'Expand view' : 'Compact view'}
              >
                {compactMode ? (
                  <Maximize2 size={16} />
                ) : (
                  <Minimize2 size={16} />
                )}
              </Button>
            )}
          </PageHeader>
          <CardContent
            className={
              isMobile
                ? 'flex flex-col gap-4 p-4'
                : 'overflow-x-auto overflow-y-visible'
            }
          >
            {isMobile ? (
              sortedProjects.length > 0 ? (
                <div className='flex flex-col gap-4'>
                  {sortedProjects.map((project) => renderProjectCard(project))}
                </div>
              ) : (
                <div className='py-4 text-center'>
                  <h5 className='mb-0'>{emptyMessage}</h5>
                </div>
              )
            ) : (
              <DataTable
                storageKey='surveys'
                columns={columnsFromHeadings([
                  { content: 'Survey', style: { width: '50%' } },
                  { content: 'Annotation Sets', style: { width: '50%' } },
                ])}
                data={cellRows(tableData)}
                getRowId={(row) => row.id}
                pageSize={5}
                emptyMessage={emptyMessage}
              />
            )}
          </CardContent>
          {isOrganizationAdmin && (
            <CardFooter className='flex justify-center'>
              <div className='inline-block'>
                <Button
                  variant='primary'
                  onClick={() => showModal('newSurvey')}
                >
                  New Survey
                </Button>
              </div>
            </CardFooter>
          )}
        </Card>
        {/* {process.env.NODE_ENV === 'development' && <UploadIntegrityChecker />} */}
      </div>
      <NewSurveyModal
        show={modalToShow === 'newSurvey'}
        projects={projects.map((project) => project.name.toLowerCase())}
      />
      <ConfirmationModal
        show={modalToShow === 'deleteSurvey'}
        onClose={() => {
          showModal(null);
          setSelectedProject(null);
        }}
        onConfirm={() => deleteProject(selectedProject!.id)}
        title='Delete Survey'
        body={
          <p className='mb-0'>
            Are you sure you want to delete {selectedProject?.name}?
            <br />
            This action cannot be undone.
          </p>
        }
      />
      <ConfirmationModal
        show={modalToShow === 'deleteAnnotationSet'}
        onClose={() => {
          showModal(null);
          setSelectedProject(null);
          setSelectedAnnotationSet(null);
        }}
        onConfirm={() =>
          deleteAnnotationSet(selectedProject!.id, selectedAnnotationSet!.id)
        }
        title='Delete Annotation Set'
        body={
          <p className='mb-0'>
            Are you sure you want to delete {selectedAnnotationSet?.name}?
            <br />
            This action cannot be undone.
          </p>
        }
      />
      <ConfirmationModal
        show={modalToShow === 'deleteJob'}
        title='Cancel Associated Job'
        body={
          <p className='mb-0'>
            Are you sure you want to cancel{' '}
            {selectedJob?.hidden ? 'the admin-only job' : 'the job'} "
            {selectedJob?.name}" on {selectedProject?.name}?
            <br />
            You can re-launch the job later.
          </p>
        }
        onConfirm={() => handleCancelJob()}
        onClose={() => {
          showModal(null);
          setSelectedProject(null);
          setSelectedJob(null);
        }}
      />
      {selectedProject && (
        <FilesUploadComponent
          show={modalToShow === 'addFiles'}
          fromStaleUpload={fromStaleUpload}
          handleClose={() => {
            showModal(null);
            setSelectedProject(null);
            setFromStaleUpload(false);
          }}
          project={{ id: selectedProject.id, name: selectedProject.name }}
        />
      )}
      {selectedProject && selectedAnnotationSet && (
        <AnnotationSetResults
          show={modalToShow === 'annotationSetResults'}
          onClose={() => {
            showModal(null);
            setSelectedProject(null);
            setSelectedAnnotationSet(null);
          }}
          annotationSet={selectedAnnotationSet}
          surveyId={selectedProject.id}
        />
      )}
      {selectedAnnotationSet && selectedProject && (
        <AnnotationCountModal
          setId={selectedAnnotationSet.id}
          projectId={selectedProject.id}
          show={modalToShow === 'annotationCount'}
          handleClose={() => {
            showModal(null);
            setSelectedAnnotationSet(null);
          }}
        />
      )}
      {selectedAnnotationSet && selectedProject && (
        <EditAnnotationSetModal
          show={modalToShow === 'editAnnotationSet'}
          handleClose={() => {
            showModal(null);
            setSelectedProject(null);
            setSelectedAnnotationSet(null);
          }}
          project={selectedProject}
          categories={selectedProject.categories}
          annotationSet={selectedAnnotationSet}
          setAnnotationSet={(annotationSet) => {
            if (!selectedProject) return;
            updateProjectInCache(selectedProject.id, (prev) =>
              prev
                ? {
                    ...prev,
                    annotationSets: prev.annotationSets.map(
                      (set: { id: string }) =>
                        set.id === annotationSet.id ? annotationSet : set,
                    ),
                  }
                : prev,
            );
          }}
          setEditSurveyTab={setTab}
        />
      )}
      {selectedProject && (
        <AddAnnotationSetModal
          show={modalToShow === 'addAnnotationSet'}
          onClose={() => {
            showModal(null);
            setSelectedProject(null);
          }}
          project={selectedProject}
          allProjects={projects}
          addAnnotationSet={(annotationSet) => {
            if (!selectedProject) return;
            updateProjectInCache(selectedProject.id, (prev) =>
              prev
                ? {
                    ...prev,
                    annotationSets: [
                      ...prev.annotationSets,
                      {
                        id: annotationSet.id,
                        name: annotationSet.name,
                      } as (typeof prev.annotationSets)[number],
                    ],
                  }
                : prev,
            );
            // Log asynchronously without blocking
            logAdminAction(
              client,
              user.userId,
              `Added annotation set "${annotationSet.name}" to project "${selectedProject?.name}"`,
              selectedProject?.id || '',
              selectedProject?.organizationId || '',
            ).catch(console.error);
          }}
        />
      )}
      {selectedProject && selectedAnnotationSet && (
        <LaunchAnnotationSetModal
          key={adminLaunch ? 'admin' : 'team'}
          show={modalToShow === 'launchAnnotationSet'}
          adminOnly={adminLaunch}
          annotationSet={selectedAnnotationSet}
          project={selectedProject}
          onOptimisticStatus={(projectId, status) => {
            updateProjectInCache(projectId, (prev) =>
              prev ? { ...prev, status } : prev,
            );
            setSelectedProject((prev) =>
              prev && prev.id === projectId ? { ...prev, status } : prev,
            );
          }}
        />
      )}
      {selectedProject && (
        <EditSurveyModal
          show={modalToShow === 'editSurvey'}
          onClose={() => {
            showModal(null);
            // setSelectedProject(null);
          }}
          project={selectedProject}
          openTab={tab}
        />
      )}
    </>
  );
}
