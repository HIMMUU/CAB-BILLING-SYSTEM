import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { InvoicesService } from './invoices.service';
import { CreateInvoiceDto } from './dto/create-invoice.dto';
import { UpdateInvoiceDto } from './dto/update-invoice.dto';
import { CancelInvoiceDto } from './dto/cancel-invoice.dto';
import { Permissions } from '../common/decorators/permissions.decorator';
import { Permission } from '../common/constants/permissions';
import { InvoiceStatus } from '@prisma/client';
import * as express from 'express';

@Controller('invoices')
export class InvoicesController {
  constructor(private readonly invoicesService: InvoicesService) {}

  @Post()
  @Permissions(Permission.INVOICE_CRUD)
  create(@Body() createInvoiceDto: CreateInvoiceDto) {
    return this.invoicesService.create(createInvoiceDto);
  }

  @Get('uninvoiced-trips')
  @Permissions(Permission.INVOICE_CRUD)
  findUninvoicedTrips() {
    return this.invoicesService.findUninvoicedTrips();
  }

  @Get()
  findAll(
    @Query('page') page?: number,
    @Query('limit') limit?: number,
    @Query('search') search?: string,
    @Query('status') status?: InvoiceStatus,
    @Query('customerId') customerId?: string,
    @Query('excludeCancelled') excludeCancelled?: string,
  ) {
    return this.invoicesService.findAll({
      page,
      limit,
      search,
      status,
      customerId,
      excludeCancelled: excludeCancelled === 'true',
    });
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.invoicesService.findOne(id);
  }

  @Patch(':id')
  @Permissions(Permission.INVOICE_CRUD)
  update(@Param('id') id: string, @Body() updateInvoiceDto: UpdateInvoiceDto) {
    return this.invoicesService.update(id, updateInvoiceDto);
  }

  @Patch(':id/cancel')
  @Permissions(Permission.INVOICE_CRUD)
  cancel(
    @Param('id') id: string,
    @Body() cancelInvoiceDto: CancelInvoiceDto,
  ) {
    return this.invoicesService.cancel(id, cancelInvoiceDto);
  }

  @Delete(':id/items/:itemId')
  @Permissions(Permission.INVOICE_CRUD)
  removeItem(@Param('id') id: string, @Param('itemId') itemId: string) {
    return this.invoicesService.removeItemFromInvoice(id, itemId);
  }

  @Post(':id/items')
  @Permissions(Permission.INVOICE_CRUD)
  addItems(@Param('id') id: string, @Body('tripIds') tripIds: string[]) {
    return this.invoicesService.addTripsToInvoice(id, tripIds);
  }

  @Delete(':id')
  @Permissions(Permission.INVOICE_CRUD)
  remove(@Param('id') id: string) {
    return this.invoicesService.remove(id);
  }

  @Get(':id/pdf')
  async getPdf(@Param('id') id: string, @Res() res: express.Response) {
    try {
      const pdfBuffer = await this.invoicesService.generatePdf(id);
      res.set({
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="invoice-${id}.pdf"`,
        'Content-Length': pdfBuffer.length,
      });
      res.end(pdfBuffer);
    } catch (err: any) {
      const status = err.status || 500;
      res.status(status).json({
        statusCode: status,
        message: err.message || 'Failed to generate invoice PDF',
        error: err.name || 'Internal Server Error',
      });
    }
  }
}
