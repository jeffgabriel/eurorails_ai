import { LoadService } from '../services/LoadService';
import { api } from '../lobby/shared/api';
import { LoadType } from '../../shared/types/LoadTypes';

jest.mock('../lobby/shared/api', () => ({
  api: { getLoadState: jest.fn(), getDroppedLoads: jest.fn() },
}));

const getDroppedLoads = api.getDroppedLoads as jest.Mock;

describe('LoadService dropped loads', () => {
  const service = LoadService.getInstance();

  beforeEach(async () => {
    (api.getLoadState as jest.Mock).mockResolvedValue([
      { loadType: LoadType.Wine, availableCount: 3, totalCount: 3, cities: ['Wien'] },
    ]);
    getDroppedLoads.mockResolvedValue([{ city_name: 'Wien', type: LoadType.Oil }]);
    await service.loadInitialState('game-1');
    await service.refreshDroppedLoads('game-1');
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should report the load that a drop sends back to the tray', () => {
    expect(service.getLoadsReplacedByDrop('Wien', LoadType.Labor)).toEqual([LoadType.Oil]);
  });

  it('should report nothing for a city without a dropped load', () => {
    expect(service.getLoadsReplacedByDrop('Berlin', LoadType.Labor)).toEqual([]);
  });

  it('should report nothing for a load the city produces', () => {
    expect(service.getLoadsReplacedByDrop('Wien', LoadType.Wine)).toEqual([]);
  });

  it('should report nothing when the same load is already there', () => {
    expect(service.getLoadsReplacedByDrop('Wien', LoadType.Oil)).toEqual([]);
  });

  it('should see a load another player dropped after a refresh', async () => {
    getDroppedLoads.mockResolvedValue([{ city_name: 'Berlin', type: LoadType.Coal }]);

    await service.refreshDroppedLoads('game-1');

    expect(service.getLoadsReplacedByDrop('Berlin', LoadType.Labor)).toEqual([LoadType.Coal]);
    expect(service.getLoadsReplacedByDrop('Wien', LoadType.Labor)).toEqual([]);
  });
});
