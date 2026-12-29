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
