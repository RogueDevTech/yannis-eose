import { Module } from '@nestjs/common';
import { OrdersModule } from '../orders/orders.module';
import { CartOrdersModule } from '../cart-orders/cart-orders.module';
import { CacheModule } from '../common/cache/cache.module';
import { ExternalOrdersController } from './external-orders.controller';
import { ExternalOrdersService } from './external-orders.service';

@Module({
  imports: [OrdersModule, CartOrdersModule, CacheModule],
  controllers: [ExternalOrdersController],
  providers: [ExternalOrdersService],
})
export class ExternalOrdersModule {}
