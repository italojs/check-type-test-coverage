// Imports the covered type through a path alias ("pkg/thing") instead of the
// relative "./thing". The alias only resolves when the tool is given the
// tsconfig that declares it — so without --tsconfig this assertion can't be
// attributed and the file reports 0%.
import type { Thing } from "pkg/thing";

declare function expectTypeOf<T>(value?: T): void;

expectTypeOf<Thing>();
