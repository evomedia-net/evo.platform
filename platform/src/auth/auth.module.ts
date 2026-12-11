// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { Module } from '@nestjs/common';
import { AuthController, JwksController, MembersController } from './auth.controller';
import { AuthService } from './auth.service';
import { AccountFlowsService } from './account-flows.service';
import { SignupService } from './signup.service';
import { EmailModule } from '../email/email.module';

@Module({
  imports: [EmailModule],
  controllers: [AuthController, JwksController, MembersController],
  providers: [AuthService, AccountFlowsService, SignupService],
  exports: [AuthService],
})
export class AuthModule {}
