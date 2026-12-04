import { defineFunction } from '@aws-amplify/backend';

export const linkHerdCandidate = defineFunction({
  name: 'linkHerdCandidate',
  resourceGroupName: 'data',
  runtime: 24,
  timeoutSeconds: 30,
  memoryMB: 512,
});
