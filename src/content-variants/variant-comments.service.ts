import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';

/** Longest note; the review card shows it in full. */
export const MAX_VARIANT_COMMENT_LENGTH = 2_000;
/** Notes kept on one post: the review card lists all of them, so there is a ceiling. */
export const MAX_VARIANT_COMMENTS = 100;

/** What the review card shows of a note: its text, when, and who wrote it. */
export const variantCommentSelect = {
  id: true,
  body: true,
  createdAt: true,
  author: { select: { id: true, displayName: true } },
} satisfies Prisma.ContentVariantCommentSelect;

/** The notes of a post as the variant list returns them, oldest first. */
export const variantCommentsInclude = {
  select: variantCommentSelect,
  orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  take: MAX_VARIANT_COMMENTS,
} satisfies Prisma.ContentVariant$commentsArgs;

/**
 * Admin review notes under one post in "Content đợi duyệt". Posts belong to
 * one owner and are only seen by that owner, so the signed-in admin writing a
 * note is the post's owner; every role that can read the post reads its notes
 * (they come with the variant list).
 */
@Injectable()
export class VariantCommentsService {
  constructor(private readonly prisma: PrismaService) {}

  async add(userId: string, variantId: string, text: string) {
    const body = text.trim();
    if (!body) throw new BadRequestException('Nhận xét không được để trống');
    if (body.length > MAX_VARIANT_COMMENT_LENGTH) throw new BadRequestException(`Nhận xét dài tối đa ${MAX_VARIANT_COMMENT_LENGTH} ký tự`);
    const variant = await this.prisma.contentVariant.findFirst({
      where: { id: variantId, content: { ownerId: userId } },
      select: { id: true, _count: { select: { comments: true } } },
    });
    if (!variant) throw new NotFoundException('Không tìm thấy bài này');
    if (variant._count.comments >= MAX_VARIANT_COMMENTS) {
      throw new ConflictException(`Bài này đã có ${MAX_VARIANT_COMMENTS} nhận xét. Xoá bớt nhận xét cũ rồi thêm lại.`);
    }
    return this.prisma.contentVariantComment.create({ data: { variantId: variant.id, authorId: userId, body }, select: variantCommentSelect });
  }

  async remove(userId: string, variantId: string, commentId: string): Promise<{ deleted: true }> {
    const removed = await this.prisma.contentVariantComment.deleteMany({
      where: { id: commentId, variantId, variant: { content: { ownerId: userId } } },
    });
    if (!removed.count) throw new NotFoundException('Không tìm thấy nhận xét này');
    return { deleted: true };
  }
}
