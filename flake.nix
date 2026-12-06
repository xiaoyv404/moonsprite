{
  description = "MoonSprite development environment";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    systems.url = "github:nix-systems/default";
  };

  outputs =
    {
      nixpkgs,
      systems,
      ...
    }:
    let
      inherit (nixpkgs) lib;
    in
    {
      devShells = lib.genAttrs (import systems) (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          inherit (pkgs.stdenv.hostPlatform) isDarwin isLinux;
        in
        {
          default = pkgs.mkShell {
            nativeBuildInputs =
              with pkgs;
              [
                nodejs_22
                # Use the exact pnpm version declared in package.json.
                corepack_22
                cargo
                rustc
                rustfmt
              ]
              ++ lib.optionals isLinux [ pkg-config ];

            buildInputs =
              with pkgs;
              lib.optionals isDarwin [ apple-sdk ]
              ++ lib.optionals isLinux [
                gtk3
                webkitgtk_4_1
                libayatana-appindicator
                librsvg
              ];
          };
        }
      );
    };
}
