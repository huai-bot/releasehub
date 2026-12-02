import { dispatch } from './bridge';

export type AssistantPermission = 'readOnly' | 'confirm' | 'full';
export interface AssistantOperation { title: string; detail: string }
export interface AssistantReceipt { operation: AssistantOperation; ok: boolean; message: string }
export type AssistantStep = { step: 'send'; text: string } | { step: 'continue' } | { step: 'resolve'; id: string; approved: boolean };
export type AssistantOutcome =
  | { status: 'reply'; text: string }
  | { status: 'continue'; receipt: AssistantReceipt }
  | { status: 'confirm'; id: string; operation: AssistantOperation }
  | { status: 'stopped'; receipt: AssistantReceipt | null };

export const getPermission = () => dispatch('assistant_workspace_permission', {});
export const setPermission = (permission: AssistantPermission, acknowledged: boolean) => dispatch('assistant_workspace_set_permission', { permission, acknowledged });
export const stepAssistant = (request: AssistantStep) => dispatch('assistant_workspace_step', { request });
export const stopAssistant = (reset = false) => dispatch('assistant_workspace_stop', { reset });
