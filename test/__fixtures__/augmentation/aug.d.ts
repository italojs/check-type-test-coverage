// A package whose entire public surface is module augmentation: it adds members
// to another module's namespace and exports nothing of its own at the top level.
// Without --augmentation this file counts 0 declarations (a free 100%); with it,
// the members it contributes are counted.
declare module "host" {
  namespace Host {
    function added(flag: boolean): void;
    const version: string;
  }
}

export {};
