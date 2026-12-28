import { NotFoundException } from '@nestjs/common';

export function importNotFound(importId: string): NotFoundException {
  return new NotFoundException(`Bank import with ID ${importId} not found`);
}
