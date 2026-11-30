// Project roles. See docs/decisions/0011-authentication-and-authorization.md. A file inherits the role of its
// project's membership; there are no per-file grants in v1.

export type Role = 'owner' | 'editor' | 'viewer';

export const ROLES: readonly Role[] = ['owner', 'editor', 'viewer'];

const RANK: Record<Role, number> = { viewer: 0, editor: 1, owner: 2 };

export function roleAtLeast(role: Role, min: Role): boolean {
  return RANK[role] >= RANK[min];
}

/** Send ops, create/rename/delete pages and files. */
export function canEdit(role: Role): boolean {
  return roleAtLeast(role, 'editor');
}

/** Invite/remove members, change roles, rename/delete the project. */
export function canManageProject(role: Role): boolean {
  return role === 'owner';
}

export function isRole(v: unknown): v is Role {
  return v === 'owner' || v === 'editor' || v === 'viewer';
}
