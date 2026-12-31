import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { RoleName } from '@prisma/client';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import type { PrismaService } from '../database/prisma.service';
import { ContentVariantsController } from './content-variants.controller';
import { ContentVariantsService } from './content-variants.service';
import type { VariantApprovalService } from './variant-approval.service';
import { MAX_VARIANT_COMMENTS, variantCommentSelect, variantCommentsInclude, VariantCommentsService } from './variant-comments.service';

function prismaWith(variant: { id: string; _count: { comments: number } } | null, deleted = 1) {
  const findFirst = jest.fn().mockResolvedValue(variant);
  const create = jest.fn((input: { data: { body: string } }) => Promise.resolve({
    id: 'comment-1', body: input.data.body, createdAt: new Date('2026-12-18T02:00:00Z'), author: { id: 'admin-1', displayName: 'Admin' },
  }));
  const deleteMany = jest.fn().mockResolvedValue({ count: deleted });
  const prisma = { contentVariant: { findFirst }, contentVariantComment: { create, deleteMany } } as unknown as PrismaService;
  return { prisma, findFirst, create, deleteMany };
}

describe('VariantCommentsService', () => {
  it('adds a trimmed note under a post the admin owns, with the admin as its author', async () => {
    const { prisma, findFirst, create } = prismaWith({ id: 'variant-1', _count: { comments: 2 } });
    await expect(new VariantCommentsService(prisma).add('admin-1', 'variant-1', '  Bớt giọng quảng cáo ở đoạn mở bài.  '))
      .resolves.toMatchObject({ body: 'Bớt giọng quảng cáo ở đoạn mở bài.', author: { displayName: 'Admin' } });
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'variant-1', content: { ownerId: 'admin-1' } } }));
    expect(create).toHaveBeenCalledWith({ data: { variantId: 'variant-1', authorId: 'admin-1', body: 'Bớt giọng quảng cáo ở đoạn mở bài.' }, select: variantCommentSelect });
  });

  it('refuses a blank or too long note, a post of another owner, and a post already full of notes', async () => {
    const blank = prismaWith({ id: 'variant-1', _count: { comments: 0 } });
    await expect(new VariantCommentsService(blank.prisma).add('admin-1', 'variant-1', '   ')).rejects.toBeInstanceOf(BadRequestException);
    await expect(new VariantCommentsService(blank.prisma).add('admin-1', 'variant-1', 'x'.repeat(2_001))).rejects.toBeInstanceOf(BadRequestException);
    expect(blank.findFirst).not.toHaveBeenCalled();

    const foreign = prismaWith(null);
    await expect(new VariantCommentsService(foreign.prisma).add('admin-1', 'variant-9', 'Ổn')).rejects.toBeInstanceOf(NotFoundException);
    expect(foreign.create).not.toHaveBeenCalled();

    const full = prismaWith({ id: 'variant-1', _count: { comments: MAX_VARIANT_COMMENTS } });
    await expect(new VariantCommentsService(full.prisma).add('admin-1', 'variant-1', 'Thêm nữa')).rejects.toBeInstanceOf(ConflictException);
    expect(full.create).not.toHaveBeenCalled();
  });

  it('deletes a note only from a post the admin owns', async () => {
    const owned = prismaWith(null, 1);
    await expect(new VariantCommentsService(owned.prisma).remove('admin-1', 'variant-1', 'comment-1')).resolves.toEqual({ deleted: true });
    expect(owned.deleteMany).toHaveBeenCalledWith({ where: { id: 'comment-1', variantId: 'variant-1', variant: { content: { ownerId: 'admin-1' } } } });

    const other = prismaWith(null, 0);
    await expect(new VariantCommentsService(other.prisma).remove('admin-1', 'variant-1', 'comment-2')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('returns every post with its notes, oldest first, and lets only administrators add or delete them', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const approverOff = { enabled: () => false } as unknown as VariantApprovalService;
    await new ContentVariantsService({ contentVariant: { findMany } } as unknown as PrismaService, approverOff).list('admin-1', 'content-1');
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ include: expect.objectContaining({ comments: variantCommentsInclude }) as unknown }));

    for (const name of ['addComment', 'removeComment']) {
      const handler = Object.getOwnPropertyDescriptor(ContentVariantsController.prototype, name)!.value as object;
      expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([RoleName.ADMIN]);
    }
  });
});
