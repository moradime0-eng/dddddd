import { Router, Request, Response } from 'express';
import { authGuard, permissionGuard } from '../auth/auth.middleware';
import { validateRequest } from '../../shared/validation';
import {
  listGatewaysValidator,
  createGatewayValidator,
  updateGatewayValidator,
  statusPatchValidator,
  notesValidators,
  terminalValidators,
  routingValidators,
  settlementValidators,
} from './gateway.validators';
import { gatewaysController } from './gateways.controller';

export const gatewaysRouter = Router();

// Specific routes BEFORE /:id to avoid param capture
gatewaysRouter.get('/dashboard/summary', authGuard, permissionGuard(['gateway.view']), (req: Request, res: Response) => gatewaysController.dashboard(req, res));

gatewaysRouter.get('/routing/rules', authGuard, permissionGuard(['gateway.routing']), routingValidators.list, validateRequest, (req: Request, res: Response) => gatewaysController.listRoutingRules(req, res));
gatewaysRouter.post('/routing/rules', authGuard, permissionGuard(['gateway.routing']), routingValidators.create, validateRequest, (req: Request, res: Response) => gatewaysController.createRoutingRule(req, res));
gatewaysRouter.put('/routing/rules/:ruleId', authGuard, permissionGuard(['gateway.routing']), routingValidators.update, validateRequest, (req: Request, res: Response) => gatewaysController.updateRoutingRule(req, res));
gatewaysRouter.delete('/routing/rules/:ruleId', authGuard, permissionGuard(['gateway.routing']), routingValidators.remove, validateRequest, (req: Request, res: Response) => gatewaysController.removeRoutingRule(req, res));

// Collection + item
gatewaysRouter.get('/', authGuard, permissionGuard(['gateway.view']), listGatewaysValidator, validateRequest, (req: Request, res: Response) => gatewaysController.list(req, res));
gatewaysRouter.post('/', authGuard, permissionGuard(['gateway.create']), createGatewayValidator, validateRequest, (req: Request, res: Response) => gatewaysController.create(req, res));
gatewaysRouter.get('/:id', authGuard, permissionGuard(['gateway.view']), (req: Request, res: Response) => gatewaysController.get(req, res));
gatewaysRouter.put('/:id', authGuard, permissionGuard(['gateway.update']), updateGatewayValidator, validateRequest, (req: Request, res: Response) => gatewaysController.update(req, res));
gatewaysRouter.patch('/:id/status', authGuard, permissionGuard(['gateway.activate', 'gateway.suspend']), statusPatchValidator, validateRequest, (req: Request, res: Response) => gatewaysController.patchStatus(req, res));
gatewaysRouter.delete('/:id', authGuard, permissionGuard(['gateway.delete']), (req: Request, res: Response) => gatewaysController.remove(req, res));

// Sub-resources
gatewaysRouter.get('/:id/health', authGuard, permissionGuard(['gateway.view']), (req: Request, res: Response) => gatewaysController.health(req, res));
gatewaysRouter.get('/:id/analytics', authGuard, permissionGuard(['gateway.view']), (req: Request, res: Response) => gatewaysController.analytics(req, res));
gatewaysRouter.get('/:id/timeline', authGuard, permissionGuard(['gateway.view']), (req: Request, res: Response) => gatewaysController.timeline(req, res));

gatewaysRouter.get('/:id/notes', authGuard, permissionGuard(['gateway.note']), notesValidators.list, validateRequest, (req: Request, res: Response) => gatewaysController.listNotes(req, res));
gatewaysRouter.post('/:id/notes', authGuard, permissionGuard(['gateway.note']), notesValidators.create, validateRequest, (req: Request, res: Response) => gatewaysController.addNote(req, res));
gatewaysRouter.put('/:id/notes/:noteId', authGuard, permissionGuard(['gateway.note']), notesValidators.update, validateRequest, (req: Request, res: Response) => gatewaysController.updateNote(req, res));
gatewaysRouter.delete('/:id/notes/:noteId', authGuard, permissionGuard(['gateway.note']), notesValidators.remove, validateRequest, (req: Request, res: Response) => gatewaysController.removeNote(req, res));

gatewaysRouter.get('/:id/terminals', authGuard, permissionGuard(['gateway.view']), terminalValidators.list, validateRequest, (req: Request, res: Response) => gatewaysController.listTerminals(req, res));
gatewaysRouter.post('/:id/terminals', authGuard, permissionGuard(['gateway.update']), terminalValidators.create, validateRequest, (req: Request, res: Response) => gatewaysController.addTerminal(req, res));
gatewaysRouter.put('/:id/terminals/:terminalId', authGuard, permissionGuard(['gateway.update']), terminalValidators.update, validateRequest, (req: Request, res: Response) => gatewaysController.updateTerminal(req, res));
gatewaysRouter.delete('/:id/terminals/:terminalId', authGuard, permissionGuard(['gateway.update']), terminalValidators.remove, validateRequest, (req: Request, res: Response) => gatewaysController.removeTerminal(req, res));

gatewaysRouter.get('/:id/settlement', authGuard, permissionGuard(['gateway.view']), settlementValidators.get, validateRequest, (req: Request, res: Response) => gatewaysController.getSettlement(req, res));
gatewaysRouter.put('/:id/settlement', authGuard, permissionGuard(['gateway.update']), settlementValidators.update, validateRequest, (req: Request, res: Response) => gatewaysController.updateSettlement(req, res));
