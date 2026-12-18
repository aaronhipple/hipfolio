import { checkSyntheticE2eFixtures } from '../src/test/checkSyntheticE2eFixtures';

export default function globalSetup() {
  checkSyntheticE2eFixtures();
}
