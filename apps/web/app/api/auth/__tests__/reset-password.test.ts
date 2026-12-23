import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// Reset hesla je i úklid po kompromitaci účtu: staré session a API tokeny CLI
// přestávají platit a e-mail je doručeným odkazem ověřený.

const mockTokenFindUnique = vi.fn();
const mockUserFindUnique = vi.fn();
const mockUserUpdate = vi.fn();
const mockResetDeleteMany = vi.fn();
const mockVerificationDeleteMany = vi.fn();
const mockApiTokenDeleteMany = vi.fn();
const mockCliCodeDeleteMany = vi.fn();
vi.mock('@/lib/infrastructure/db', () => ({
  prisma: {
    passwordResetToken: {
      findUnique: (...args: unknown[]) => mockTokenFindUnique(...args),
      delete: vi.fn(),
      deleteMany: (...args: unknown[]) => mockResetDeleteMany(...args),
    },
    user: {
      findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
      update: (...args: unknown[]) => mockUserUpdate(...args),
    },
    verificationToken: {
      deleteMany: (...args: unknown[]) => mockVerificationDeleteMany(...args),
    },
    apiToken: { deleteMany: (...args: unknown[]) => mockApiTokenDeleteMany(...args) },
    cliAuthCode: { deleteMany: (...args: unknown[]) => mockCliCodeDeleteMany(...args) },
    $transaction: (ops: unknown[]) => Promise.all(ops),
  },
}));
vi.mock('bcryptjs', () => ({ default: { hash: vi.fn(async () => 'new-hash') } }));

import { POST } from '@/app/api/auth/reset-password/route';

function request(body: unknown): NextRequest {
  return new NextRequest('http://localhost/api/auth/reset-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-locale': 'cs' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockTokenFindUnique.mockResolvedValue({
    id: 'reset-1',
    email: 'a@example.com',
    expiresAt: new Date(Date.now() + 60_000),
  });
});

describe('POST /api/auth/reset-password', () => {
  it('změní heslo, zneplatní session i API tokeny a ověří e-mail neověřeného účtu', async () => {
    mockUserFindUnique.mockResolvedValue({ id: 'u1', emailVerified: null });

    const res = await POST(request({ token: 'raw', password: 'nove-heslo-1' }));

    expect(res.status).toBe(200);
    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: {
        password: 'new-hash',
        passwordChangedAt: expect.any(Date),
        emailVerified: expect.any(Date),
      },
    });
    expect(mockApiTokenDeleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
    expect(mockCliCodeDeleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
    expect(mockResetDeleteMany).toHaveBeenCalledWith({ where: { email: 'a@example.com' } });
    expect(mockVerificationDeleteMany).toHaveBeenCalledWith({
      where: { identifier: 'a@example.com' },
    });
  });

  it('ověřenému účtu datum ověření nepřepisuje', async () => {
    mockUserFindUnique.mockResolvedValue({ id: 'u1', emailVerified: new Date('2026-01-01') });

    await POST(request({ token: 'raw', password: 'nove-heslo-1' }));

    expect(mockUserUpdate.mock.calls[0]![0].data).not.toHaveProperty('emailVerified');
  });

  it('odmítne heslo kratší než 8 znaků', async () => {
    const res = await POST(request({ token: 'raw', password: '1234567' }));

    expect(res.status).toBe(400);
    expect(mockUserUpdate).not.toHaveBeenCalled();
  });
});
