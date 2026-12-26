// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "VisualAnchor",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .library(name: "VisualAnchorCore", targets: ["VisualAnchorCore"]),
        .library(name: "VisualAnchorServer", targets: ["VisualAnchorServer"]),
        .executable(name: "va", targets: ["VisualAnchorCLI"]),
        .executable(name: "VisualAnchorApp", targets: ["VisualAnchorApp"])
    ],
    targets: [
        .target(
            name: "VisualAnchorCore",
            path: "Sources/VisualAnchorCore"
        ),
        .target(
            name: "VisualAnchorServer",
            dependencies: ["VisualAnchorCore"],
            path: "Sources/VisualAnchorServer"
        ),
        .executableTarget(
            name: "VisualAnchorCLI",
            dependencies: ["VisualAnchorCore"],
            path: "Sources/VisualAnchorCLI"
        ),
        .executableTarget(
            name: "VisualAnchorApp",
            dependencies: ["VisualAnchorCore", "VisualAnchorServer"],
            path: "Sources/VisualAnchorApp"
        ),
        .testTarget(
            name: "VisualAnchorTests",
            dependencies: ["VisualAnchorCore", "VisualAnchorServer"],
            path: "Tests/VisualAnchorTests"
        )
    ]
)
