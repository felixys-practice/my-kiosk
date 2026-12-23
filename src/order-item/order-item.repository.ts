import { Injectable } from '@nestjs/common';
import { PrismaService, TransactionClient } from 'src/prisma/prisma.service';

@Injectable()
export class OrderItemRepository {
  constructor(private readonly prisma: PrismaService) {}

  async createOrderItem() {}

  async getOrderItem(orderId: string, tx?: TransactionClient) {
    return await (tx ?? this.prisma).orderItem.findMany({
      where: { orderId },
    });
  }
}
