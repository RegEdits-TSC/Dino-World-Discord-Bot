import { allSpecies } from './species/index.js';
import type { Rarity } from './types.js';

// Describe features shared by every variant of a shell. The portrait is a
// separate upload and must never be hinted at by the unopened egg.
const shells = {
  common: 'speckled white',
  uncommon: 'green',
  rare: 'blue',
  epic: 'purple',
  legendary: 'golden',
  mythic: 'black with glowing orange cracks',
} satisfies Record<Rarity, string>;

export function shellDescription(rarity: string, cracked: boolean): string | undefined {
  if (!Object.hasOwn(shells, rarity)) return undefined;
  const color = shells[rarity as Rarity];
  return cracked
    ? `The ${rarity} egg has split open over the nest. Its shell is ${color}.`
    : `The ${rarity} egg rests in a nest. Its shell is ${color}.`;
}

// Key visual details by the artwork, independently of the player's name
// for the animal. New species can still use shared art without an entry.
const portraits = new Map<string, string>([
  ['allosaurus', 'rust-red scales and a cream throat'],
  ['ankylodocus', 'a long green neck and small spikes along the head'],
  ['ankylosaurus', 'layers of brown armor and pointed cheek plates'],
  ['archelon', 'a broad hooked beak and an olive green head'],
  ['baryonyx', 'a narrow green snout lined with small teeth'],
  ['brachiosaurus', 'a small head high on a blue-gray neck'],
  ['carnotaurus', 'a red face and two short black horns'],
  ['ceratosaurus', 'teal scales and a pale horn on its nose'],
  ['compsognathus', 'a slender green snout and white throat'],
  ['cryolophosaurus', 'a curling pale blue crest above a dark blue face'],
  ['deinosuchus', 'a broad blue-gray jaw and a row of gold back plates'],
  ['dilophosaurus', 'two teal crests above a golden face'],
  ['dryosaurus', 'a bright green face and a short beak'],
  ['elasmosaurus', 'a slender blue neck curving up to a narrow head'],
  ['gallimimus', 'a tan face, rounded eye and pale beak'],
  ['giganotosaurus', 'dark stripes running down a green neck'],
  ['henodus', 'a broad flat head and sandy shell'],
  ['hesperornis', 'black and white feathers and a long pointed beak'],
  ['iguanodon', 'an olive face and a heavy rounded beak'],
  ['indominus', 'pale spiky scales and curled claws'],
  ['indoraptor', 'a thin gold stripe along a nearly black body'],
  ['kronosaurus', 'a blue head and long jaws studded with teeth'],
  ['leaellynasaura', 'a red head and a large dark eye'],
  ['lesothosaurus', 'a tan face and a small hooked beak'],
  ['liopleurodon', 'long blue flippers spread out beneath it'],
  ['maiasaura', 'a golden body and a broad duckbill'],
  ['massospondylus', 'a lavender head and a long pale neck'],
  ['microceratus', 'a small green frill and hooked beak'],
  ['mosasaurus', 'open jaws and a pale belly between blue flippers'],
  ['nanuqsaurus', 'an icy blue and white face'],
  ['nasutoceratops', 'two long horns above a pink face and dark red frill'],
  ['othnielia', 'a golden neck and short pale beak'],
  ['ouranosaurus', 'a fan of tall orange spines along its back'],
  ['pachycephalosaurus', 'a red domed skull edged with small spikes'],
  ['pachyrhinosaurus', 'a gray frill and thick bony nose'],
  ['parasaurolophus', 'a long blue crest sweeping back above a yellow face'],
  ['pteranodon', 'a pointed orange crest and long beak'],
  ['quetzalcoatlus', 'a red crest and a long upright white neck'],
  ['scorpios_rex', 'black stripes across a golden face'],
  ['sinosaurus', 'dark green scales and a bright red eye'],
  ['spinoraptor', 'a tall orange sail and a slender green body'],
  ['spinosaurus', 'a red sail behind a long narrow snout'],
  ['stegoceratops', 'pale horns and a broad purple frill'],
  ['stegosaurus', 'tall dark-edged plates along a green back'],
  ['struthiomimus', 'a blue-gray head and a short pale beak'],
  ['therizinosaurus', 'blue feathers around an orange beak'],
  ['thescelosaurus', 'a dark green face and a broad rounded beak'],
  ['triceratops', 'three horns and a broad tan frill'],
  ['tylosaurus', 'a long blue-gray snout and a row of sharp teeth'],
  ['tyrannosaurus', 'a deep red head, cream throat and tiny arms'],
  ['ultimasaurus', 'dark armor and long spikes above its eyes'],
  ['velociraptor', 'a rust-colored face and feathers swept back from a yellow eye'],
]);

const shared = new Map<string, string>([
  ['bruiser-carnivore', 'a red dinosaur with a dark ridged brow'],
  ['bruiser-herbivore', 'a green dinosaur with a broad beak'],
  ['support-carnivore', 'a purple and blue dinosaur with a yellow eye'],
  ['support-herbivore', 'a yellow dinosaur with turquoise spots'],
  ['swift-carnivore', 'a teal dinosaur with orange stripes'],
  ['swift-herbivore', 'a slender tan dinosaur with a pale throat'],
  ['tank-carnivore', 'a blue dinosaur with a heavy brow'],
  ['tank-herbivore', 'a stocky green dinosaur with a broad snout'],
]);

const names = new Map(allSpecies().map(s => [s.id, s.name]));

export function portraitDescription(art: string): string | undefined {
  const fallback = shared.get(art);
  if (fallback) return `Shared illustration of ${fallback}.`;
  const species = names.get(art);
  if (!species) return undefined;
  const detail = portraits.get(art);
  return detail ? `${species} with ${detail}.` : `Portrait of ${species}.`;
}

// Shared details only. Lighting and secondary details can change with the selected variant.
const banners = new Map<string, string>([
  ['achievements', 'A green dinosaur admires a trophy case under spotlights.'],
  ['battle_defeat', 'A green dinosaur hangs its head in a gray arena lined with torn flags.'],
  ['battle_victory', 'A green dinosaur raises its head in triumph above a sunlit arena.'],
  ['battles', 'Armored dinosaurs pass under a wooden gate in a rocky canyon.'],
  ['care_neglect', 'A drooping dinosaur stands beside an empty feeding trough.'],
  ['care', 'A green dinosaur waits beside a full feeding trough and hay bales.'],
  ['collect', 'A register and coins sit on a wooden kiosk counter by the trail.'],
  ['daily', 'A small dinosaur studies three notices pinned to a board in the forest.'],
  ['dex', 'An illustrated field notebook lies open on a desk beside plants and sketches.'],
  ['dino_roster', 'Colorful dinosaurs gather behind a low fence in a sunny clearing.'],
  ['duel', 'Two dinosaurs face each other in a fenced arena.'],
  ['eggs_incubator', 'Eggs glow under heat lamps in a row of glass incubators.'],
  ['event-amber_storm', 'Amber light fills a valley of paddocks beneath swirling clouds.'],
  ['event-blood_moon', 'A giant red moon hangs over the park and its torchlit gates.'],
  ['event-bumper_harvest', 'Rows of crops and baskets of produce fill a lush green valley.'],
  ['event-clear_skies', 'A sunny trail leads from a thatched hut toward distant blue mountains.'],
  ['event-cold_snap', 'Snow blankets the park buildings and fences beside an icy path.'],
  ['event-fossil_rush', 'A large fossil skeleton lies exposed at a dig beside green fields.'],
  ['event-heat_wave', 'Bright sunlight beats down on a dry, dusty paddock.'],
  ['event-market_panic', 'People crowd around market stalls and scattered goods in a town square.'],
  ['event-migration_season', 'Herds gather along a valley road as flocks fill the golden sky.'],
  ['gene_lab', 'Rows of glowing amber specimens line a laboratory aisle.'],
  ['gene_splice', 'A glowing strand of DNA floats over a glass panel in the lab.'],
  ['guests', 'Small dinosaurs gather by a park entrance beneath a cable car.'],
  ['help', 'Open wooden gates frame a trail into a valley of dinosaurs.'],
  ['landmark', 'A dinosaur statue stands above a circular fountain flanked by flags.'],
  ['leaderboards', 'A gold trophy towers above a podium surrounded by dinosaurs and confetti.'],
  ['lots', 'Fences divide empty building plots along a dusty road.'],
  ['rescue', 'A vehicle shines its headlights on a green dinosaur near a broken gate.'],
  ['season', 'A small dinosaur looks up at a medal and colorful seasonal banners.'],
  ['sell', 'A ledger and scales rest beside an open chest on a wooden table.'],
  ['shop_food_market', 'A striped market canopy shades piles of greens, fruit, fish and meat.'],
  ['trading', 'Two dinosaurs face each other across crates at a striped market stall.'],
]);

const sites = new Map<string, string>([
  ['abyssal_trench-banner', 'Blue light filters into a deep ocean trench above glowing rocks.'],
  ['abyssal_trench-thumb', 'A dark underwater canyon with a golden glow on the seabed.'],
  ['amber_ridge-banner', 'Glowing amber deposits dot the walls of a rocky desert ravine.'],
  ['amber_ridge-thumb', 'An insect is trapped inside a glowing piece of amber.'],
  ['coastal_dig-banner', 'A rib cage lies half buried in a marked dig on a sandy beach.'],
  ['coastal_dig-thumb', 'A fossil skull rests beside a palm tree on the sand.'],
  ['containment_site-banner', 'Floodlights shine over high fences and a reinforced gate.'],
  ['containment_site-thumb', 'A fortified gate stands behind several rows of fencing.'],
  ['continental_divide-banner', 'A herd of long-necked dinosaurs crosses a steep mountain valley.'],
  ['continental_divide-thumb', 'A long-necked dinosaur looks out between snowy peaks.'],
  ['founders_park-banner', 'Vines cover a stone archway framing a trail into the old park.'],
  ['founders_park-thumb', 'An overgrown stone arch frames a group of explorers.'],
  ['frozen_cliffs-banner', 'Blue ice cliffs tower over a frozen shoreline.'],
  ['frozen_cliffs-thumb', 'A dinosaur skeleton is trapped inside a block of blue ice.'],
  ['mainland_ferry-banner', 'A large ferry lists beside a dock lined with cargo containers.'],
  ['mainland_ferry-thumb', 'A loading ramp leads onto the ferry beside a coil of rope.'],
  ['ruined_city-banner', 'Plants cover an elevated roadway and abandoned city buildings.'],
  ['ruined_city-thumb', 'Water spills from an overgrown fountain between tall buildings.'],
  ['volcano_core-banner', 'A river of molten lava winds through dark volcanic rocks.'],
  ['volcano_core-thumb', 'A volcano erupts, sending streams of lava down its slopes.'],
]);

const battles = new Map<string, string>([
  ['boss-abyssal_trench-portrait', 'A blue reptile with a bright orange eye, sharp teeth and water dripping from its jaws.'],
  ['boss-amber_ridge-portrait', 'A golden-brown dinosaur with a spiny brow and long rows of teeth.'],
  ['boss-coastal_dig-portrait', 'A teal dinosaur with a long, narrow snout and interlocking teeth.'],
  ['boss-containment_site-portrait', 'A black dinosaur with bright yellow-green stripes, a tall sail and a metal collar.'],
  ['boss-continental_divide-portrait', 'A dark gray dinosaur with thick horns and a broad jaw.'],
  ['boss-founders_park-portrait', 'A heavily armored dinosaur with sharp spikes along its head and shoulders.'],
  ['boss-frozen_cliffs-portrait', 'A blue and white flying reptile with a long pointed beak and swept-back crest.'],
  ['boss-mainland_ferry-portrait', 'A pale gray dinosaur with a rough hide and a long toothy jaw.'],
  ['boss-ruined_city-portrait', 'A rust-colored flying reptile with a long beak and a pointed crest.'],
  ['boss-volcano_core-portrait', 'A dark dinosaur with glowing orange streaks like lava across its face.'],
]);

const scenes = { banners, sites, battles };

export function sceneDescription(kind: keyof typeof scenes, name: string): string | undefined {
  return scenes[kind].get(name);
}
